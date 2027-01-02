import { sessionSpendContext } from "@shared/llm-spend.ts";
import { envVar } from "../config.ts";
import { runJobStructured } from "../llm/jobs.ts";
import { createLimiter, parseModelJson } from "../llm/structured.ts";
import { unref } from "../util/timers.ts";
import { EvaluationDebounce } from "../util/debounce.ts";
import { GOAL_OPERATOR_HANDOFF_ONLY, GOAL_UNSUPPORTED, goalLine, hasOperatorHandoffHold } from "@shared/goal.ts";
import type { Registry } from "../registry.ts";
import type { Session, SessionGoal } from "@shared/types.ts";
import type { TranscriptWindow } from "../harness/types.ts";
import { answeredReply, buildGoalPrompt, GOAL_CONTEXT_POLICY, GoalSchema, promptProvenance } from "./prompt.ts";
import { goalTranscriptSize, readGoalWindow } from "./source.ts";
import { contextualHandoffRestriction, explicitHandoffRestriction, isStandaloneHandoffRelease, withoutHandoffRestrictions } from "./handoff-restrictions.ts";
import { clampPrompt } from "../util/prompt-text.ts";
import type { RefinerIntentHooks } from "../intent/proposals.ts";

// Tier 2: reconcile each human prompt with the durable session objective, in captured
// revision order, with one headless model call on the cheap tier.
//
// A poller rather than an event listener, on purpose. The trigger is entirely in the data -
// Tier 1 increments `promptRevision` on every new prompt, and this advances
// `resolvedPromptRevision` when it has classified one - so a restart resumes correctly,
// and rapid prompts remain a durable ordered queue across debounce windows and restarts.
//
// There is still no kill switch (Q3). Failure handling is fail-closed, not configuration: if
// the provider is missing, logged out, or slow, the card keeps its last durable objective and
// automatic completion stays paused at the unresolved revision. What IS configurable is which
// provider and which model - the `goal` job in `@shared/llm-jobs.ts`, edited in Settings,
// resolved per call.
//
// A model verdict is never a reason to pause. An amendment whose proposed objective fails the
// mechanical preservation check below resolves as steering: the objective and its version stand,
// the rationale says so with a stable "Treated as steering:" marker, the reason is logged, and
// the queue moves on. It used to stamp `unclear` and latch the head, which paused prompted
// wrap-up with no surface and no exit - a session bound to a Workflow simply never reached it.

/** How often to look for a goal needing refinement. Cheap: a map lookup per live session. */
const GOAL_POLL_MS = Number(envVar("GOAL_POLL_MS") ?? 5000);
/**
 * Per-session floor between refinements. A session answering prompts in quick succession
 * would otherwise spawn a subprocess per prompt; the first sighting is always due
 * immediately, so a new session's goal still lands within a poll tick.
 */
const GOAL_REFRESH_MS = Number(envVar("GOAL_REFRESH_MS") ?? 60_000);
/**
 * Sized for Haiku emitting one short object from a ~12-turn window.
 *
 * Was 30s, reasoned against the wrong consequence: a goal that takes half a minute has
 * already failed at being a glanceable status line, which is true of the CARD but not of
 * what this call actually gates. An unresolved revision pauses automatic wrap-up and parks a
 * managed ship task with no owner - not a rendering delay. Measured on real headless Haiku
 * goal calls: five for five answered, at 28.2s, 56.9s, 28.3s, 52.0s and 31.2s, so the 30s cap
 * was killing three of five HEALTHY calls mid-flight, and (before `cause`-aware retry below)
 * every one of those got latched as a permanent "unclear" verdict. 120s is roughly 2x the
 * observed 56.9s maximum. Once the retry below is proven out, this cap could come back down -
 * but that would be a second unmeasured guess landing in the same change, so it stays here.
 */
const GOAL_TIMEOUT_MS = Number(envVar("GOAL_TIMEOUT_MS") ?? 120_000);
/**
 * How many times a TRANSPORT failure (spawn/timeout/exit - evidence about the machine, never
 * about the human's instruction) gets retried before this revision falls back to today's
 * fail-closed latch.
 *
 * No new timer: each attempt already rides the per-session `debounce` floor below
 * (`GOAL_REFRESH_MS`), so three attempts cost roughly one and two refresh windows of total
 * wait - an escalating budget for free, without a second scheduling mechanism next to the one
 * the poller already owns.
 */
const MAX_TRANSPORT_ATTEMPTS = 3;
/**
 * Concurrent model runs across every session.
 *
 * Per-caller by construction - `llm/structured.ts` owns no global count because the daemon
 * and the Foreman worker are separate processes and a module cannot cap across that boundary.
 * This is the daemon's own ceiling: a 20-card dashboard all answering prompts at once must not
 * fork 20 subprocesses.
 */
const GOAL_CONCURRENCY = 2;
/**
 * How often to sweep orphaned goals, and how stale one must be to go.
 *
 * Hourly like the transcript pruner, and for the same reason: this is storage hygiene, not a
 * deadline. A week rather than the transcripts' day because a goal is far cheaper to keep and
 * an orphan is not always garbage - a `/clear` rotates the note key and strands the old row
 * while the human is still working in that session, and a daemon restart re-reads the table.
 * Seven days is comfortably past the point where anything could still want the row back.
 */
const GOAL_PRUNE_INTERVAL_MS = Number(envVar("GOAL_PRUNE_INTERVAL_MS") ?? 60 * 60 * 1000);
const GOAL_PRUNE_AGE_MS = Number(envVar("GOAL_PRUNE_AGE_MS") ?? 7 * 24 * 60 * 60 * 1000);

/**
 * The refiner's intent hooks (docs/plans/editable-intent, plan section 4a), bound by the daemon to
 * its registry and reviews (`refinerIntentHooks`). Absent in a test that drives the refiner alone,
 * which then behaves as it does with the preview off.
 */
export interface GoalRefinerOptions {
  intent?: RefinerIntentHooks;
}

export function startGoalRefiner(registry: Registry, options: GoalRefinerOptions = {}): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Rides the existing 5s poll rather than owning a timer, so it inherits the tick's
   * stop/restart and error handling. `0` means "never swept", so the first tick past
   * `sessionsObserved` prunes - the sweep that matters, since a daemon that has just restarted is
   * holding every orphan the table ever accumulated.
   */
  let lastPrune = 0;
  let spokenPrune: AbortController | undefined;
  const limit = createLimiter(GOAL_CONCURRENCY);
  const debounce = new EvaluationDebounce(GOAL_REFRESH_MS);
  /**
   * Sessions with a refinement already inside the limiter or provider call.
   *
   * The debounce is a launch-rate floor, not an in-flight lock. A provider call that lasts
   * longer than that floor leaves the same durable prompt due on a later poll, which used to
   * launch a duplicate call for the same session. The durable compare-and-set discarded the
   * second result, but it could not unspend the second model run. Keep concurrency across
   * different sessions while admitting only one refinement per session at a time.
   */
  const refining = new Set<string>();
  /**
   * The pending revision whose intent reconciliation last failed, per session.
   *
   * This closes the retry race around the durable `unclear` stamp below. Without either
   * guard, every tick would re-offer the same session and the debounce would faithfully
   * spawn a doomed subprocess every 60s. Keyed on the prompt, so a new instruction always
   * gets a fresh attempt with the newer context. What is paused is one classification, not
   * the session, and no later revision can leapfrog it.
   *
   * In-memory on purpose: a daemon restart retrying once per session is the cheap, correct
   * side of that trade, and it is how a transient outage eventually heals.
   */
  const failedFor = new Map<string, string>();
  /**
   * In-flight retry count for a TRANSPORT failure, per session, keyed the same way as
   * `failedFor` so a new instruction resets it exactly as it resets that latch.
   *
   * Cleaned up for dead sessions on the same sweep as `failedFor`, for the same reason: an
   * evicted session's id must not accumulate here forever. In-memory on purpose, same trade
   * as `failedFor` - a daemon restart forgets the count and starts a fresh three attempts,
   * which is the cheap, correct side of that trade.
   */
  const transportAttempts = new Map<string, { key: string; attempts: number }>();
  /**
   * Legacy `unclear` verdicts already found to need no reconsideration, keyed like `failedFor`
   * plus the transcript size that answer was read from. Spares the window read on every poll
   * while the transcript is unchanged; one that grows is read again, so a reply still being
   * written when first inspected is found once it lands. A restart reads each one once more,
   * the same cheap side of the trade `failedFor` takes. No model call is ever made on this path.
   */
  const contextChecked = new Map<string, string>();

  const tick = (): void => {
    if (stopped) return;
    try {
      const live = registry.liveSessions();
      for (const s of live) {
        // Before the due check, which may read the transcript: a session already classifying
        // has nothing to gain from it until that call settles.
        if (refining.has(s.id)) continue;
        // While an intent card of any source is open for the conversation, classify nothing: later
        // instructions wait in the queue, in order, until the operator answers it.
        if (options.intent?.cardOpen(s)) continue;
        const pending = dueForRefine(registry, s, failedFor, contextChecked);
        if (!pending) continue;
        // Claimed only once everything else says go, because a claim consumes the window
        // whether or not any work follows it.
        if (!debounce.claim(s.id)) continue;
        refining.add(s.id);
        void refine(
          registry,
          s,
          pending,
          limit,
          failedFor,
          transportAttempts,
          () => stopped,
          options.intent,
        ).finally(() => refining.delete(s.id));
      }
      const liveIds = new Set(live.map((x) => x.id));
      for (const id of failedFor.keys()) if (!liveIds.has(id)) failedFor.delete(id);
      for (const id of transportAttempts.keys()) if (!liveIds.has(id)) transportAttempts.delete(id);
      for (const id of contextChecked.keys()) if (!liveIds.has(id)) contextChecked.delete(id);
      const now = Date.now();
      // `sessionsObserved` before the window, not inside it: this tick runs before the poller's
      // first sweep has returned, and claiming the hour on a sweep the registry is going to
      // refuse would push the boot prune - the one that matters - a full hour out.
      if (registry.sessionsObserved() && now - lastPrune >= GOAL_PRUNE_INTERVAL_MS) {
        lastPrune = now;
        const n = registry.pruneGoals(now - GOAL_PRUNE_AGE_MS);
        if (n > 0) console.log(`[goal] pruned ${n} orphaned goal(s)`);
        // The invite table shares the goal table's accumulation shape (a row per key a
        // dispatch ever touched, stranded for good by any rotation the daemon missed),
        // so it prunes on the same tick, window, and live-key safety property.
        const invites = registry.pruneForemanInvites(now - GOAL_PRUNE_AGE_MS);
        if (invites > 0) console.log(`[goal] pruned ${invites} orphaned foreman invite(s)`);
        // And launch presentation markers, which accumulate the same way for the same
        // reason: one row per conversation Mission Control ever launched, stranded for good
        // by every /clear that follows. Same tick, same window, same live-key safety
        // property - a third timer would be a third place to get that property wrong.
        const launches = registry.pruneLaunchTurns(now - GOAL_PRUNE_AGE_MS);
        if (launches > 0) console.log(`[goal] pruned ${launches} orphaned launch marker(s)`);
        // And delegated-turn senders, one row per message a controller sent a conversation.
        const delegated = registry.pruneDelegatedTurns(now - GOAL_PRUNE_AGE_MS);
        if (delegated > 0) console.log(`[goal] pruned ${delegated} orphaned delegated-turn sender(s)`);
        // And the plugin names on messages sent with one.
        const plugins = registry.prunePluginMessages(now - GOAL_PRUNE_AGE_MS);
        if (plugins > 0) console.log(`[goal] pruned ${plugins} orphaned plugin message(s)`);
        // And review-message deliveries that never found their turn (`review-deliveries.ts`).
        // Isolated: this prune walks transcripts, and a failure there must not skip the cleanup
        // below, which `lastPrune` has already scheduled away until the next window.
        try {
          const reviewDeliveries = registry.pruneReviewDeliveries(now, now - GOAL_PRUNE_AGE_MS);
          if (reviewDeliveries > 0) console.log(`[goal] pruned ${reviewDeliveries} unbound review-message deliveries`);
        } catch (err) {
          console.error("[goal] review-message delivery prune failed:", err instanceof Error ? err.message : String(err));
        }
        if (!spokenPrune) {
          spokenPrune = new AbortController();
          void registry.pruneExpiredSpokenTurns(now, now - GOAL_PRUNE_AGE_MS, spokenPrune.signal).then(count => {
            if (count > 0) console.log(`[voice] pruned ${count} expired spoken reservation(s)`);
          }).catch(err => console.error("[voice] spoken reservation prune failed:", err)).finally(() => { spokenPrune = undefined; });
        }
        // And the launch standing-instruction snapshots, which accumulate identically -
        // one row per session that ever received one, up to 8,000 characters each. Same
        // tick, same window, same live-key safety property.
        const standing = registry.pruneStandingInstructions(now - GOAL_PRUNE_AGE_MS);
        if (standing > 0)
          console.log(`[goal] pruned ${standing} orphaned standing-instruction snapshot(s)`);
        // And launch work unit records, their twin: one row per session whose agent was
        // started with a work unit. Same tick, same window, same live-key safety property.
        const launchUnits = registry.pruneLaunchWorkUnits(now - GOAL_PRUNE_AGE_MS);
        if (launchUnits > 0) console.log(`[goal] pruned ${launchUnits} orphaned launch work unit record(s)`);
        // And session blockers, which ride the same note key. An exit alone never ends one, so
        // only a key no session has held for the window goes.
        const blockers = registry.pruneBlockers(now - GOAL_PRUNE_AGE_MS, now);
        if (blockers > 0) console.log(`[goal] pruned ${blockers} orphaned session blocker(s)`);
      }
    } catch (err) {
      console.error("[goal] poll failed:", err);
    }
    if (stopped) return;
    timer = unref(setTimeout(tick, GOAL_POLL_MS));
  };

  void tick();
  return () => {
    stopped = true;
    spokenPrune?.abort();
    if (timer) clearTimeout(timer);
  };
}

interface PendingRefinement {
  goal: SessionGoal;
  prompt: SessionGoal["pendingPrompts"][number];
  /**
   * The revision is already resolved `unclear` under an older goal-context policy, and is
   * offered once more because the model can now see what that verdict could not. Nothing is
   * written until a verdict returns, so a restart mid-call simply offers it again.
   */
  reconsider?: true;
  /**
   * For a reconsideration, the window whose answered reply passed the check. The prompt is built
   * from this window, not from a later read, so the verdict it stamps is always one that saw the
   * reply: a transcript that changes or vanishes meanwhile cannot leave a policy stamp on a
   * verdict judged without it.
   */
  window?: TranscriptWindow;
}

function failureKey(pending: PendingRefinement): string {
  // Include the current queue tail. A newly captured instruction is new context worth one
  // retry of the blocked head, while identical polls remain suppressed.
  return `${pending.prompt.revision}:${pending.prompt.prompt ?? "<lost>"}:${pending.goal.promptRevision}`;
}

/**
 * A line that is nothing but an absolute filesystem path - an attachment the human pasted
 * under their request, such as a screenshot. Bare paths only: a path inside a sentence is
 * part of that sentence.
 */
function isPathLine(line: string): boolean {
  const trimmed = line.trim();
  // A bare path with no spaces, or a multi-segment path whose last segment is a file with an
  // extension - which is how a macOS screenshot ("/Users/me/Desktop/Screen Shot.png") arrives.
  // The extension is what keeps a sentence that merely starts with a path out of this set.
  return /^\/\S+$/.test(trimmed) || /^\/(?:[^/]+\/)+[^/]+\.[A-Za-z0-9]{1,8}$/.test(trimmed);
}

/**
 * The objective as the preservation check reads it. Path lines are dropped on both sides so
 * a model that restates the request without its attachment line is not judged to have
 * dropped the request; the stored text is never edited here (see `retainPathLines`).
 */
function comparableObjective(value: string): string {
  return value
    .split("\n")
    .filter((line) => !isPathLine(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Every path line of the current objective that an accepted amendment omits, appended in
 * original order. The comparison ignores those lines, so without this a model could drop an
 * attachment from the durable contract - and from the next frozen run contract - merely by
 * leaving it out.
 *
 * Never clamped here. `clampPrompt` elides the middle of an over-long text, and the middle of
 * a proposal that already fills the storage bound is the objective the preservation check just
 * validated. A result that would need clamping is refused by the caller instead.
 */
function retainPathLines(current: string | null, proposed: string): string {
  if (!current) return proposed;
  const present = new Set(proposed.split("\n").filter(isPathLine).map((line) => line.trim()));
  const missing: string[] = [];
  for (const line of current.split("\n")) {
    const path = line.trim();
    if (!isPathLine(path) || present.has(path)) continue;
    present.add(path);
    missing.push(path);
  }
  return missing.length ? `${proposed}\n${missing.join("\n")}` : proposed;
}

/** Which mechanical rule an amendment broke. Named so the log can say, never the text. */
type PreservationFailure =
  | "no-current-objective"
  | "not-a-prefix"
  | "no-additive-connector"
  | "retracting-word"
  | "attachments-exceed-limit";

/**
 * Amendments may extend the completion contract, never rewrite it from scratch. Requiring
 * the prior contract as the explicit prefix makes preservation mechanically checkable
 * instead of trusting a schema-valid model classification to preserve it semantically.
 *
 * Returns null when the objective is preserved, otherwise the rule that failed.
 */
function amendmentPreservationFailure(
  current: string | null,
  proposed: string,
): PreservationFailure | null {
  const prior = current ? comparableObjective(current) : "";
  if (!prior) return "no-current-objective";
  const next = comparableObjective(proposed);
  if (!next.startsWith(prior)) return "not-a-prefix";
  const addition = next.slice(prior.length).trim();
  if (!/^(?:[.;,:+-]\s*)?(?:also\b|additionally\b|and\b|plus\b)/.test(addition)) {
    return "no-additive-connector";
  }
  return /(?:\b(?:but|except|instead|drop|remove|omit|ignore|discard|relax|weaken|narrow|replace|supersede|abandon|cancel|undo|retract)\b|\bno longer\b|\bnot required\b|\bneed not\b|\brather than\b)/.test(
    addition,
  )
    ? "retracting-word"
    : null;
}

/**
 * The latest instruction's resolved `unclear` verdict, offered once more when it was judged
 * without the reply it answers and that reply can now be quoted whole: either the verdict
 * predates the reply section and the reply was clipped from what the classifier was shown, or
 * it was judged under the current policy while the reply was missing for a reason that can clear
 * (`contextPending`). Null for anything else.
 *
 * This is the supported recovery for a session parked by that clipping - a finished
 * implementation idle because "go forward with your recommendation" reached the model without
 * the recommendation. A reply still too long to quote whole is not offered. It re-asks the same
 * question about the same human revision, with its text, capture time and objective version
 * unchanged; it opens no revision and writes nothing
 * until a verdict returns. Every gate after it is the ordinary one: the verdict is the model's
 * reading of the HUMAN instruction, a genuinely ambiguous approval comes back `unclear` again,
 * and the stamped policy means no verdict is ever re-rolled. A short reply the old classifier
 * already saw whole is left exactly as judged.
 */
function clippedVerdictDue(
  s: Session,
  goal: SessionGoal,
  failedFor: Map<string, string>,
  contextChecked: Map<string, string>,
): PendingRefinement | null {
  if (
    goal.relationship !== "unclear" ||
    goal.pendingPrompts.length > 0 ||
    goal.resolvedPromptRevision !== goal.promptRevision ||
    goal.promptRevision < 2 ||
    !goal.prompt ||
    ((goal.contextPolicy ?? 0) >= GOAL_CONTEXT_POLICY && !goal.contextPending)
  ) return null;
  const pending: PendingRefinement = {
    goal,
    prompt: {
      revision: goal.promptRevision,
      prompt: goal.prompt,
      ...(goal.latestPromptAcceptedAt === undefined ? {} : { acceptedAt: goal.latestPromptAcceptedAt }),
    },
    reconsider: true,
  };
  const key = `${failureKey(pending)}:${goal.objectiveVersion}:${goalTranscriptSize(s) ?? "none"}`;
  if (failedFor.get(s.id) === failureKey(pending) || contextChecked.get(s.id) === key) return null;
  // A reply too long to quote whole is still not shown, so asking again could change nothing.
  const window = readGoalWindow(s);
  const reply = answeredReply(window, goal.prompt, goal.latestPromptAcceptedAt,
    promptProvenance(goal, pending.prompt));
  // A pending verdict saw no reply at all, so any reply now quotable is new; an older verdict
  // saw each turn's first 400 characters, so only a clipped reply is.
  if (!window || reply?.text == null || (!goal.contextPending && !reply.clipped)) {
    contextChecked.set(s.id, key);
    return null;
  }
  return { ...pending, window };
}

/** The oldest unresolved prompt, or null when there is nothing safe to reconcile. */
function dueForRefine(
  registry: Registry,
  s: Session,
  failedFor: Map<string, string>,
  contextChecked: Map<string, string>,
): PendingRefinement | null {
  if (GOAL_UNSUPPORTED[s.agent]) return null;
  const goal = registry.getGoal(s.id);
  if (!goal?.prompt) return null;
  // The revision pair gates completion; the persisted prompt list preserves the content and
  // order behind that gap. The objective's display source cannot represent either fact.
  if (goal.resolvedPromptRevision >= goal.promptRevision) {
    return clippedVerdictDue(s, goal, failedFor, contextChecked);
  }
  const prompt = goal.pendingPrompts[0] ?? {
    // A defensive fail-closed barrier for an in-memory fixture or corrupt row that claims an
    // unresolved gap without its durable prompt queue.
    revision: goal.resolvedPromptRevision + 1,
    prompt: null,
  };
  const pending = { goal, prompt };
  if (failedFor.get(s.id) === failureKey(pending)) return null;
  return pending;
}

async function refine(
  registry: Registry,
  s: Session,
  pending: PendingRefinement,
  limit: <T>(fn: () => Promise<T>) => Promise<T>,
  failedFor: Map<string, string>,
  transportAttempts: Map<string, { key: string; attempts: number }>,
  isStopped: () => boolean,
  intent?: RefinerIntentHooks,
): Promise<void> {
  const { goal, prompt } = pending;
  // A conversation's first instruction is its opening, unless the conversation was seeded by
  // carrying its task's intent over (phase 5): then it is classified against that intent like any
  // later instruction, because forcing `initial` would overwrite the carried text with it.
  const initial = prompt.revision === 1 && !registry.intentCarriedOver(s.id);
  try {
    await limit(async () => {
      if (!prompt.prompt) {
        // A pre-queue build already discarded this revision's text. Nothing can honestly
        // classify it now, so keep the revision unresolved and automation paused.
        failedFor.set(s.id, failureKey(pending));
        const current = registry.getGoal(s.id);
        if (current?.pendingPrompts[0]?.revision === prompt.revision) {
          registry.upsertGoal(s.id, {
            relationship: "unclear",
            rationale:
              "An earlier unresolved instruction was not durably captured; automatic wrap-up remains paused.",
          });
        }
        return;
      }
      const window = pending.window ?? readGoalWindow(s);
      const provenance = promptProvenance(goal, prompt);
      // Whether this classification will see no reply for a reason that can clear later: the
      // transcript unreadable, the instruction or its reply not yet in view, or its own turn
      // not yet provable. Too long, repeated and no-reply cases are final and never rechecked.
      const answered = initial ? undefined : answeredReply(window, prompt.prompt, prompt.acceptedAt, provenance);
      const replyMayArrive = answered === null ||
        (answered?.text === null && (answered.unavailable === "outside the window" || answered.unavailable === "unverifiable"));
      const r = await runJobStructured<typeof GoalSchema>(
        "goal",
        buildGoalPrompt({
          session: s,
          currentObjective: goal.objective,
          initial,
          prompt: prompt.prompt,
          window,
          ...(prompt.acceptedAt === undefined ? {} : { promptAcceptedAt: prompt.acceptedAt }),
          promptProvenance: provenance,
        }),
        (raw) => parseModelJson(raw, GoalSchema),
        "Goal",
        {
          spendContext: sessionSpendContext(s),
          timeoutMs: GOAL_TIMEOUT_MS,
          // The observer exists precisely so a caller with a durable lifecycle can refuse the
          // JSON-syntax retry after its owner has stopped. Without one, `cause: "cancelled"`
          // is unreachable from this call site and the branch below is dead code: shutdown
          // arrives as a killed child, which is indistinguishable from a real transport
          // failure at the provider boundary. `finish` has nothing to record here - the
          // `llm_calls` ledger belongs to callers that write rows.
          observer: { start: () => !isStopped(), finish: () => {} },
        },
      );
      if (r.kind === "failed") {
        if (r.cause === "cancelled") {
          // The daemon is stopping mid-attempt (or stopped just before this one started).
          // Nothing here is evidence about the instruction OR the provider, so nothing is
          // written and nothing latches: the next poll - this daemon once it is back up,
          // or the next one - finds the same unresolved revision and tries again clean.
          return;
        }
        if (r.cause === "transport") {
          // A spawn/timeout/exit failure is evidence about the MACHINE, never about the
          // human's instruction, so it must not be stamped as an "unclear" verdict - that
          // value means the instruction itself was ambiguous, and `resolvedSessionIntent`
          // treats it as a durable answer. Retry a bounded number of times instead, riding
          // the per-session debounce floor below for spacing rather than owning a second
          // timer.
          //
          // Except when the refiner itself has already been stopped. Daemon shutdown runs
          // `stopGoalRefiner()` and THEN `killLiveLlmRuns()` (see `server/index.ts`), so a
          // call that was in flight across those two lines comes back as a killed child -
          // a transport failure by every signal the provider boundary can offer, and
          // actually a cancellation. No observer can catch that one: it is not between
          // attempts, it is inside one. Counting it would spend a retry the next daemon has
          // to repeat, and on the third such kill it would persist "the classifier could not
          // be reached" about a machine that was merely turned off.
          if (isStopped()) return;
          const key = failureKey(pending);
          const prior = transportAttempts.get(s.id);
          const attempts = (prior?.key === key ? prior.attempts : 0) + 1;
          if (attempts < MAX_TRANSPORT_ATTEMPTS) {
            transportAttempts.set(s.id, { key, attempts });
            console.error(
              `[goal] ${s.name}: transport attempt ${attempts}/${MAX_TRANSPORT_ATTEMPTS} failed, retrying: ${r.reason}`,
            );
            return;
          }
          // Retries exhausted. Fail closed like any other failure - keep the objective and
          // leave this revision at the head - but the persisted text must name the real
          // cause rather than claim ambiguity. `relationship` is left untouched (never set
          // to "unclear" here): the dashboard already renders this session as "resolving"
          // while any revision is unresolved and never surfaces `rationale` in that state,
          // so there is no card that would otherwise show a stale relationship either.
          transportAttempts.delete(s.id);
          failedFor.set(s.id, key);
          const current = registry.getGoal(s.id);
          if (
            current?.pendingPrompts[0]?.revision === prompt.revision &&
            current.pendingPrompts[0].prompt === prompt.prompt
          ) {
            registry.upsertGoal(s.id, {
              rationale: `The classifier could not be reached after ${MAX_TRANSPORT_ATTEMPTS} attempts: ${r.reason}`,
            });
          }
          console.error(`[goal] ${s.name}: ${r.reason}`);
          return;
        }
        // cause === "parse": the model answered, but nothing it said validated. That IS a
        // real signal about the reply, so today's fail-closed behaviour stands unchanged.
        failedFor.set(s.id, failureKey(pending));
        const current = registry.getGoal(s.id);
        if (
          current?.pendingPrompts[0]?.revision === prompt.revision &&
          current.pendingPrompts[0].prompt === prompt.prompt
        ) {
          registry.upsertGoal(s.id, {
            relationship: "unclear",
            rationale: `Intent could not be reconciled: ${r.reason}`,
          });
        }
        console.error(`[goal] ${s.name}: ${r.reason}`);
        return;
      }
      // Newer prompts may arrive while the model is thinking. That is safe: they append after
      // this durable head. Only abandon the result if the head or the objective it was judged
      // against changed, which means another reconciliation won the race - or if this
      // revision was resolved meanwhile. A person accepting the objective as is resolves it
      // without moving `promptRevision` or `objectiveVersion`, so the resolved revision is the
      // fact that says this verdict arrived too late to apply.
      const current = registry.getGoal(s.id);
      // A card opened while the model was thinking: the operator decides first.
      if (intent?.cardOpen(s)) return;
      if (pending.reconsider) {
        // The same parked verdict, still parked: any new instruction, acceptance or verdict
        // since the offer makes this answer late, exactly as for a queued revision.
        if (
          !current ||
          current.pendingPrompts.length > 0 ||
          current.promptRevision !== prompt.revision ||
          current.resolvedPromptRevision !== prompt.revision ||
          current.relationship !== "unclear" ||
          current.prompt !== prompt.prompt ||
          current.objectiveVersion !== goal.objectiveVersion ||
          ((current.contextPolicy ?? 0) >= GOAL_CONTEXT_POLICY && !current.contextPending)
        ) return;
        // Names the session and revision, never instruction text (see the amendment log).
        console.log(`[goal] ${s.id}: reconsidered revision ${prompt.revision}, judged unclear before its answered reply was visible`);
      } else if (
        current?.pendingPrompts[0]?.revision !== prompt.revision ||
        current.pendingPrompts[0].prompt !== prompt.prompt ||
        current.objectiveVersion !== goal.objectiveVersion ||
        current.resolvedPromptRevision >= prompt.revision
      ) return;

      let relationship = r.value.relationship;
      if (initial) relationship = "initial";
      else if (relationship === "initial") relationship = "unclear";

      const currentObjective = current.objective ?? current.text ?? null;
      let rationale = r.value.reason;
      let failed =
        relationship === "amend"
          ? amendmentPreservationFailure(currentObjective, r.value.objective)
          : null;
      // The contract an accepted amendment would store: the proposal plus any attachment line
      // of the current objective it omitted. If that no longer fits the storage bound, storing
      // it would clamp away part of the validated prefix, so it is refused like any other
      // amendment that does not keep the objective whole.
      const amended =
        relationship === "amend" && !failed
          ? retainPathLines(currentObjective, r.value.objective)
          : r.value.objective;
      if (relationship === "amend" && !failed && clampPrompt(amended) !== amended) {
        failed = "attachments-exceed-limit";
      }
      if (failed) {
        // A model can choose "amend" while returning a narrower objective - or call a pick
        // between offered options an amendment. Its objective is not adopted: the revision
        // resolves as steering, so the contract and its version stand, and the steering note
        // reaches the next run. The log names the session id, revision and rule, never
        // objective text: a prompt can hold anything a person typed, and a session's title
        // may be derived from it.
        console.error(
          `[goal] ${s.id}: amendment at revision ${prompt.revision} did not preserve the objective (${failed}); treated as steering`,
        );
        relationship = "steer";
        rationale = goalLine(
          `Treated as steering: the proposed amendment did not retain the current objective. ${r.value.reason}`,
          480,
        );
      }

      const humanRestriction = explicitHandoffRestriction(prompt.prompt);
      const priorRestriction = explicitHandoffRestriction(currentObjective);
      const hadHold = hasOperatorHandoffHold(currentObjective) || Boolean(priorRestriction);
      // A standalone release lets the operator confirm the reconciled objective. A
      // combined turn may revise the deliverable, but any model rewrite is insufficient
      // authority to release its hold before that objective can be reviewed.
      const requestsRelease = !initial && !humanRestriction
        && isStandaloneHandoffRelease(prompt.prompt);
      // A standalone release carries authority to remove the hold from the existing
      // contract. Disregard a model-proposed deliverable or card title on that turn.
      const mayChangeObjective = !requestsRelease && (
        relationship === "amend" || relationship === "replace" || relationship === "initial"
      );
      let objective = !mayChangeObjective
        ? currentObjective ?? current.prompt
        : relationship === "amend"
          ? amended
          : r.value.objective;
      let text = mayChangeObjective ? r.value.goal : current.text;
      const released = requestsRelease && currentObjective ? withoutHandoffRestrictions(currentObjective) : null;
      let handoffContractChanged = false;
      if (released !== null) {
        handoffContractChanged = released !== objective;
        objective = released;
        if (!released) text = null;
        relationship = handoffContractChanged ? "replace" : "steer";
        rationale = "The operator explicitly released the completion handoff.";
      }
      const preserveHold = hadHold && released === null;
      const contextualRestriction = !requestsRelease && !hadHold && hasOperatorHandoffHold(r.value.objective)
        ? contextualHandoffRestriction(prompt.prompt)
        : undefined;
      const restriction = humanRestriction
        ?? explicitHandoffRestriction(objective)
        ?? (preserveHold ? priorRestriction : contextualRestriction);
      if ((restriction || preserveHold) && objective && !hasOperatorHandoffHold(objective)) {
        // The accepted human turn can reserve handoff even when the model misses the
        // restriction or calls the turn steering. Keep any accepted implementation
        // objective and record the safety restriction in the same intent revision.
        const storedRestriction = restriction && restriction.length > 480
          ? contextualHandoffRestriction(restriction)
          : restriction;
        const restrictionLine = storedRestriction && !objective.includes(storedRestriction) ? `\n${storedRestriction}` : "";
        // The accepted objective is already bounded. Account for the small separate
        // annotation without clamping away any of the accepted requirements.
        objective = `${objective}${restrictionLine}\n${GOAL_OPERATOR_HANDOFF_ONLY}`;
        handoffContractChanged = true;
        if (relationship === "steer") {
          relationship = "amend";
          rationale = "The operator explicitly reserved the completion handoff.";
        }
      }
      // A judged session asks the operator before a `replace` or an `unclear` verdict moves anything
      // (docs/plans/editable-intent, plan section 4a). A message that restricts or releases
      // automatic handoff keeps today's handling in every session and files no card.
      if (intent && !initial && !requestsRelease && !humanRestriction
        && (relationship === "replace" || relationship === "unclear")) {
        // The session as it is now: Foreman may have been invited while the model classified.
        const decision = intent.decide(registry.getSession(s.id) ?? s, {
          relationship,
          objective: relationship === "replace" ? objective : null,
          rationale,
          instruction: prompt.prompt,
          revision: prompt.revision,
          objectiveVersion: current.objectiveVersion,
        });
        if (decision.kind === "filed") {
          // Nothing is written: the instruction stays at the head of the queue until the card is
          // answered, so the Goal reads as reconciling and Foreman waits, as it does today.
          failedFor.delete(s.id);
          transportAttempts.delete(s.id);
          return;
        }
        if (decision.kind === "steer") {
          relationship = "steer";
          rationale = decision.rationale;
          objective = currentObjective ?? current.prompt;
          text = current.text;
        }
      }
      const objectiveChanged = objective !== current.objective;
      const objectiveVersion =
        relationship === "initial"
          ? Math.max(1, current.objectiveVersion)
          : mayChangeObjective || handoffContractChanged
            ? current.objectiveVersion + (objectiveChanged ? 1 : 0)
            : current.objectiveVersion;

      registry.resolveGoal(s.id, {
        objective,
        text,
        source: "model",
        // While a newer instruction waits, the UI keeps showing that latest captured focus.
        // Resolving an older transition must not make the drawer appear to move backwards.
        // A reconsidered verdict has nothing queued behind it, so it is the latest focus too.
        focus: current.pendingPrompts.length <= 1
          ? requestsRelease ? goalLine(prompt.prompt) : r.value.focus
          : current.focus,
        relationship,
        rationale,
        objectiveVersion,
        resolvedPromptRevision: prompt.revision,
        pendingPrompts: current.pendingPrompts.slice(1),
        contextPolicy: GOAL_CONTEXT_POLICY,
        // Only a final `unclear` pauses wrap-up, so only it waits for its reply to arrive.
        contextPending: relationship === "unclear" && current.pendingPrompts.length <= 1 && replyMayArrive ? true : null,
      }, prompt.prompt);
      failedFor.delete(s.id);
      transportAttempts.delete(s.id);
    });
  } catch (err) {
    // `limit` only rejects if the body throws, which `runStructured` promises not to do -
    // but a poller must never die on a surprise, and an unhandled rejection here would take
    // the daemon down rather than one goal.
    console.error("[goal] refine failed:", err);
  }
}
