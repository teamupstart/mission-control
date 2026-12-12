import { FEATURE_FLAGS } from "@shared/feature-flag-registry.ts";
import type { FeatureFlagId } from "@shared/feature-flags.ts";
import {
  COPILOT_LANDING_WINDOW_MS,
  COPILOT_PREFERENCES_MAX,
  COPILOT_CONNECTOR_GRANTS_MAX,
  copilotLessonId,
  copilotTeachingLevel,
  type CopilotFeature,
  type CopilotLearner,
  type CopilotLearnerView,
  type CopilotPendingTip,
  type CopilotRecordLearningInput,
  type CopilotSettings,
  type CopilotTeachingLevel,
} from "@shared/copilot.ts";
import { isSystemResident, type ResidentRunSummary } from "@shared/residents.ts";
import type { ServerEvent, Task } from "@shared/types.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { openDb } from "../db.ts";
import type { Registry } from "../registry.ts";
import { readCopilotLearner, updateCopilotLearner, withFeatureUse, type CopilotLearnerUpdate } from "./learner.ts";
import {
  copilotTipRule,
  nextCopilotTip,
  pendingCopilotTip,
  withStalePendingRetired,
  withLandedLessons,
  withRaisedTip,
  type CopilotTipRecords,
} from "./tips.ts";

/** How long after a daemon event the tip engine looks again, so a burst of events is one look. */
export const COPILOT_TIP_SETTLE_MS = 1_500;
/** How often it looks with no event, for the rules that turn on time alone. */
export const COPILOT_TIP_TICK_MS = 15 * 60_000;
/** A preview flag first seen this long ago is no longer new in this release. */
const PREVIEW_NEW_MS = 30 * 86_400_000;

/** What `CopilotMemory` reads about Copilot's settings, live, every time it decides. */
export interface CopilotMemorySettings {
  settings: CopilotSettings;
  /** The daily wake's on/off: the profile's loop. Off stops tips as well. */
  loopEnabled: boolean;
  /** The achievements level the teaching level derives from, or null while achievements are off. */
  achievementsLevel: number | null;
}

export interface CopilotMemoryDeps {
  registry: Pick<Registry, "subscribe" | "listTasks" | "listResidentRuns" | "pendingReviews" | "emitCopilotTip">;
  /** Whether the `copilot` flag is on right now. */
  enabled(): boolean;
  read(): CopilotMemorySettings;
  flagEnabled(id: FeatureFlagId): boolean;
  /** Whether this machine can run voice. */
  voicePrerequisitesMet?: () => boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export type CopilotRecordOutcome = { ok: true; message: string } | { ok: false; status: 404 | 409; error: string };

const PREVIEW_FLAG_IDS = FEATURE_FLAGS.filter((flag) => flag.stage === "preview").map((flag) => flag.id as string);
const DISPATCHED = new Set<Task["status"]>(["dispatching", "running"]);

/** What a task counts toward when it leaves the backlog or is dispatched directly. */
function dispatchFeatures(task: Task): CopilotFeature[] {
  const features: CopilotFeature[] = ["task-dispatched"];
  if (task.kind === "scout") features.push("scout-run");
  if (task.workflowId) features.push("workflow-bound");
  return features;
}

/**
 * Copilot's memory on the daemon side (Phase 4, `docs/copilot.md#memory`). It is the one place the
 * daemon changes the learner record, through `learner.ts`:
 *
 * - **Feature uses.** It watches records the daemon already writes (task dispatches, queues,
 *   Workflow bindings, scouts, resident launches, call signs, flags) and the three uses only a
 *   dashboard sees, and counts each in `featuresUsed`: first and last seen, and how many.
 * - **Tips.** On those events, and every fifteen minutes, it runs the pure rules in `tips.ts`
 *   within the limits the daemon enforces, writes a firing tip as pending and announces it as the
 *   `copilot_tip` event. It never calls a model.
 * - **Landing.** A lesson or tip whose feature-use counter appears within 14 days moves to learned.
 * - **Requests.** The operator's tip buttons and Forget, and Copilot's `copilot_record_learning`.
 */
export class CopilotMemory {
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: (() => void) | null = null;
  /** Each ordinary task as last seen, so a transition is counted once. */
  private readonly tasks = new Map<string, Pick<Task, "status" | "callSign">>();
  private readonly runs = new Set<string>();
  private flagsSeen = new Map<string, boolean>();
  /** Uses noticed since the last write, applied by the next evaluation. */
  private pendingUses: Array<{ feature: CopilotFeature; at: number }> = [];
  /** The pending tip last announced, by its identity, so an unchanged one is not announced again. */
  private announced: string | null = null;
  private stopped = true;

  constructor(private readonly deps: CopilotMemoryDeps) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    for (const task of this.deps.registry.listTasks()) this.tasks.set(task.id, { status: task.status, callSign: task.callSign ?? null });
    for (const run of this.deps.registry.listResidentRuns()) this.runs.add(run.id);
    this.flagsSeen = new Map([...PREVIEW_FLAG_IDS, VOICE_FLAG].map((id) => [id, this.deps.flagEnabled(id as FeatureFlagId)]));
    this.unsubscribe = this.deps.registry.subscribe((event) => this.observe(event));
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.settleTimer) this.clearTimer(this.settleTimer);
    if (this.tickTimer) this.clearTimer(this.tickTimer);
    this.settleTimer = null;
    this.tickTimer = null;
  }

  // ---- observing ----

  private observe(event: ServerEvent): void {
    if (this.stopped) return;
    const at = this.now();
    switch (event.type) {
      case "task_upsert":
        this.observeTask(event.task, at);
        return;
      case "resident_run_upsert":
        this.observeRun(event.run, at);
        return;
      case "feature_flags":
        this.observeFlags(at);
        return;
      case "review_upsert":
      case "review_remove":
        this.schedule(COPILOT_TIP_SETTLE_MS);
        return;
      default:
        return;
    }
  }

  private observeTask(task: Task, at: number): void {
    if (task.kind === "resident") return;
    const previous = this.tasks.get(task.id);
    this.tasks.set(task.id, { status: task.status, callSign: task.callSign ?? null });
    const uses: CopilotFeature[] = [];
    if (!previous && task.status === "backlog") uses.push("task-queued");
    if (DISPATCHED.has(task.status) && (!previous || previous.status === "backlog")) uses.push(...dispatchFeatures(task));
    if (task.callSign && task.callSign !== previous?.callSign) uses.push("call-sign-set");
    if (uses.length) this.noteUses(uses, at);
    else this.schedule(COPILOT_TIP_SETTLE_MS);
  }

  private observeRun(run: ResidentRunSummary, at: number): void {
    if (this.runs.has(run.id)) {
      // A run that paused on its spend cap is a tip; look again.
      this.schedule(COPILOT_TIP_SETTLE_MS);
      return;
    }
    this.runs.add(run.id);
    if (!isSystemResident(run)) this.noteUses(["resident-launched"], at);
  }

  private observeFlags(at: number): void {
    const uses: CopilotFeature[] = [];
    for (const [id, was] of this.flagsSeen) {
      const now = this.deps.flagEnabled(id as FeatureFlagId);
      this.flagsSeen.set(id, now);
      if (!now || was) continue;
      uses.push(id === VOICE_FLAG ? "voice-enabled" : "preview-enabled");
    }
    if (uses.length) this.noteUses(uses, at);
    else this.schedule(COPILOT_TIP_SETTLE_MS);
  }

  /** Count feature uses: from the daemon's own records, or one a dashboard window reported. */
  noteUses(features: readonly CopilotFeature[], at = this.now()): void {
    for (const feature of features) this.pendingUses.push({ feature, at });
    this.schedule(COPILOT_TIP_SETTLE_MS);
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.settleTimer) this.clearTimer(this.settleTimer);
    this.settleTimer = this.setTimer(() => {
      this.settleTimer = null;
      this.evaluate();
    }, ms);
  }

  // ---- deciding ----

  /**
   * Apply the uses noticed, land what they show, and raise a tip when a rule fires within the
   * limits. Runs while the `copilot` flag is on; with it off nothing is recorded at all.
   */
  evaluate(): void {
    if (this.tickTimer) this.clearTimer(this.tickTimer);
    this.tickTimer = this.stopped ? null : this.setTimer(() => this.evaluate(), COPILOT_TIP_TICK_MS);
    if (!this.deps.enabled()) {
      this.pendingUses = [];
      return;
    }
    const uses = this.pendingUses;
    this.pendingUses = [];
    const now = this.now();
    const live = this.deps.read();
    const level = copilotTeachingLevel(live.achievementsLevel, live.settings.teachingLevel);
    let result: CopilotLearnerUpdate;
    let seeded = false;
    try {
      result = this.update((learner) => {
        let next = learner;
        // A new record's seed already counts what the daemon's records show, so a queued use of
        // one of those features would count twice; a dashboard-only use is not in the seed.
        for (const use of uses) {
          if (seeded && SEEDED_FEATURES.has(use.feature)) continue;
          next = withFeatureUse(next, use.feature, use.at);
          // Land on each use as it is counted: a later use in the same batch replaces `lastAt`,
          // and may fall outside a window this one was inside.
          next = withLandedLessons(next, use.at) ?? next;
        }
        next = this.withPreviewFlagsSeen(next, now);
        next = withLandedLessons(next, now) ?? next;
        next = withStalePendingRetired(next, this.records(next, now), !live.settings.tips.enabled || !live.loopEnabled, level) ?? next;
        const rule = nextCopilotTip(this.records(next, now), next, live.settings, level, live.loopEnabled);
        if (rule) next = withRaisedTip(next, rule, now);
        return next === learner ? null : next;
      }, now, () => { seeded = true; });
    } catch (error) {
      console.error("[copilot] the tip engine could not update the learner record:", error);
      // The record on disk is unchanged, so these uses are not counted yet: keep them for the
      // next evaluation, ahead of any noticed since. A reset or the flag off still drops them.
      this.pendingUses = [...uses, ...this.pendingUses];
      return;
    }
    if (result.ok) this.announce(pendingCopilotTip(result.learner));
  }

  private withPreviewFlagsSeen(learner: CopilotLearner, now: number): CopilotLearner {
    const unseen = PREVIEW_FLAG_IDS.filter((id) => !(id in learner.previewFlagsSeen));
    if (!unseen.length) return learner;
    return { ...learner, previewFlagsSeen: { ...learner.previewFlagsSeen, ...Object.fromEntries(unseen.map((id) => [id, now])) } };
  }

  /** The daemon records the rules read, gathered now. */
  records(learner: CopilotLearner, now: number): CopilotTipRecords {
    const tasks = this.deps.registry.listTasks();
    const questions = this.deps.registry.pendingReviews().map((review) => review.createdAt);
    const runs = this.deps.registry.listResidentRuns();
    return {
      now,
      oldestWaitingQuestionAt: questions.length ? Math.min(...questions) : null,
      voicePrerequisitesMet: this.deps.voicePrerequisitesMet?.() ?? (process.platform === "darwin" && process.arch === "arm64"),
      voiceOn: this.deps.flagEnabled(VOICE_FLAG as FeatureFlagId),
      liveSessionsWithoutCallSign: tasks.filter((task) => task.kind !== "resident" && task.status === "running" && task.sessionId && !task.callSign).length,
      prsShippedWithoutWorkflow: prsShippedWithoutWorkflow(),
      newPreviewFlagsOff: Object.entries(learner.previewFlagsSeen)
        .filter(([id, seenAt]) => seenAt > learner.createdAt && now - seenAt < PREVIEW_NEW_MS && PREVIEW_FLAG_IDS.includes(id)
          && !this.deps.flagEnabled(id as FeatureFlagId))
        .map(([id]) => id),
      residentPausedOnSpendCap: runs.some((run) => run.loopState === "paused" && (run.pauseReason ?? "").startsWith("Spend guardrail")),
    };
  }

  private announce(tip: CopilotPendingTip | null): void {
    const identity = tip ? `${tip.ruleId}:${tip.raisedAt}:${tip.text}` : null;
    if (identity === this.announced) return;
    this.announced = identity;
    this.deps.registry.emitCopilotTip(tip);
  }

  /** A change through the one writer, seeded from the daemon's records when the record is new. */
  private update(mutate: (learner: CopilotLearner) => CopilotLearner | null, now = this.now(), onSeed?: () => void): CopilotLearnerUpdate {
    return updateCopilotLearner(mutate, { now, seed: (empty) => { onSeed?.(); return this.seed(empty, now); } });
  }

  /**
   * A new record starts from what the daemon's records already show, so a person who has used
   * Mission Control for months is not told how to dispatch a task. Every preview flag shipped
   * today is recorded as seen at the start, so only a later release's are new.
   */
  private seed(empty: CopilotLearner, now: number): CopilotLearner {
    const learner: CopilotLearner = {
      ...empty,
      featuresUsed: {},
      previewFlagsSeen: Object.fromEntries(PREVIEW_FLAG_IDS.map((id) => [id, 0])),
    };
    const add = (feature: CopilotFeature, times: readonly number[]) => {
      if (!times.length) return;
      learner.featuresUsed[feature] = { firstAt: Math.min(...times), lastAt: Math.max(...times), count: times.length };
    };
    const tasks = this.deps.registry.listTasks().filter((task) => task.kind !== "resident");
    const dispatched = tasks.filter((task) => task.status !== "backlog");
    const at = (task: Task) => task.dispatchedAt ?? task.createdAt;
    add("task-dispatched", dispatched.map(at));
    add("task-queued", tasks.filter((task) => task.status === "backlog").map((task) => task.createdAt));
    add("scout-run", dispatched.filter((task) => task.kind === "scout").map(at));
    add("workflow-bound", dispatched.filter((task) => task.workflowId).map(at));
    add("call-sign-set", tasks.filter((task) => task.callSign).map((task) => task.createdAt));
    add("resident-launched", residentLaunchTimes());
    if (this.deps.flagEnabled(VOICE_FLAG as FeatureFlagId)) add("voice-enabled", [now]);
    return learner;
  }

  // ---- requests ----

  /** What Copilot knows about you, the pending tip and the teaching level. */
  view(): CopilotLearnerView {
    const now = this.now();
    const live = this.deps.read();
    const read = readCopilotLearner(now);
    return {
      status: read.status,
      learner: read.learner,
      pendingTip: read.status === "ok" ? pendingCopilotTip(read.learner) : null,
      teachingLevel: copilotTeachingLevel(live.achievementsLevel, live.settings.teachingLevel),
      settings: live.settings,
      dailyWakeOn: live.loopEnabled,
    };
  }

  teachingLevel(): CopilotTeachingLevel {
    const live = this.deps.read();
    return copilotTeachingLevel(live.achievementsLevel, live.settings.teachingLevel);
  }

  /** The tip card's buttons: Show me and Not now mark it seen; Don't suggest this dismisses its rule. */
  tipAction(ruleId: string, action: "show" | "hide" | "dismiss"): CopilotRecordOutcome {
    const now = this.now();
    let found = false;
    const result = this.update((learner) => {
      const tip = learner.tips.find((candidate) => candidate.ruleId === ruleId);
      if (!tip) return null;
      found = true;
      if (action === "dismiss") {
        if (tip.state === "dismissed") return null;
        return replaceTip(learner, { ...tip, state: "dismissed", dismissedAt: now, shownAt: tip.shownAt ?? now });
      }
      if (tip.state !== "pending") return null;
      return replaceTip(learner, { ...tip, state: "shown", shownAt: now });
    }, now);
    if (!result.ok) return { ok: false, status: 409, error: "Copilot's memory needs repair. Reset it from What Copilot knows about you." };
    if (!found) return { ok: false, status: 404, error: "No tip has that rule." };
    this.announce(pendingCopilotTip(result.learner));
    return { ok: true, message: "ok" };
  }

  /** Forget one row of What Copilot knows about you. */
  forget(kind: "lesson" | "tip" | "preference" | "connector", id: string): CopilotRecordOutcome {
    let found = false;
    const result = this.update((learner) => {
      switch (kind) {
        case "lesson": {
          const lessons = learner.lessons.filter((lesson) => lesson.id !== id);
          found = lessons.length !== learner.lessons.length;
          return found ? { ...learner, lessons } : null;
        }
        case "tip": {
          const tips = learner.tips.filter((tip) => tip.ruleId !== id);
          found = tips.length !== learner.tips.length;
          return found ? { ...learner, tips } : null;
        }
        case "preference": {
          if (!(id in learner.preferences)) return null;
          found = true;
          const { [id]: _forgotten, ...preferences } = learner.preferences;
          return { ...learner, preferences };
        }
        case "connector": {
          // Forgetting a grant means Copilot asks again before it next uses that connector.
          const connectorGrants = learner.connectorGrants.filter((grant) => grant.connector !== id);
          found = connectorGrants.length !== learner.connectorGrants.length;
          return found ? { ...learner, connectorGrants } : null;
        }
      }
    });
    if (!result.ok) return { ok: false, status: 409, error: "Copilot's memory needs repair. Reset it instead." };
    if (!found) return { ok: false, status: 404, error: "Copilot does not remember that." };
    this.announce(pendingCopilotTip(result.learner));
    return { ok: true, message: "Forgotten." };
  }

  /**
   * `copilot_record_learning`. A lesson, a preference or a tip's state, each with at most a short
   * evidence string; or `pendingTip`, which rewrites only the text of the tip already pending for
   * its rule and never creates one, so the engine's limits still decide when a tip appears.
   */
  record(input: CopilotRecordLearningInput): CopilotRecordOutcome {
    const now = this.now();
    let refusal: CopilotRecordOutcome | null = null;
    let message = "Recorded.";
    const result = this.update((learner) => {
      switch (input.kind) {
        case "lesson": {
          const id = copilotLessonId(input.topic);
          const existing = learner.lessons.find((lesson) => lesson.id === id);
          const evidence = input.evidence ?? existing?.evidence ?? "";
          const feature = input.feature ?? existing?.feature ?? null;
          if (input.state === "taught" && existing) {
            if (existing.state !== "taught") {
              refusal = { ok: false, status: 409, error: `"${existing.topic}" is already ${existing.state}: do not teach it again unless the person asks.` };
              return null;
            }
            if (now - existing.taughtAt < COPILOT_LANDING_WINDOW_MS) {
              message = `"${existing.topic}" was taught recently; it is still waiting to land.`;
              return null;
            }
            if (existing.offeredAgainAt !== null) {
              refusal = { ok: false, status: 409, error: `"${existing.topic}" was already offered twice. Stop offering it.` };
              return null;
            }
            message = `Recorded as offered once more. It will not be offered a third time.`;
            return replaceLesson(learner, { ...existing, offeredAgainAt: now, updatedAt: now, evidence, feature });
          }
          const lesson = {
            id,
            topic: input.topic,
            state: input.state,
            taughtAt: existing?.taughtAt ?? now,
            updatedAt: now,
            evidence,
            feature,
            offeredAgainAt: existing?.offeredAgainAt ?? null,
          };
          return existing ? replaceLesson(learner, lesson) : { ...learner, lessons: [...learner.lessons, lesson].slice(-200) };
        }
        case "preference": {
          if (input.action === "clear") {
            if (!(input.key in learner.preferences)) return null;
            const { [input.key]: _cleared, ...preferences } = learner.preferences;
            return { ...learner, preferences };
          }
          if (!(input.key in learner.preferences) && Object.keys(learner.preferences).length >= COPILOT_PREFERENCES_MAX) {
            refusal = { ok: false, status: 409, error: `At most ${COPILOT_PREFERENCES_MAX} preferences are kept. Clear one the person no longer needs first.` };
            return null;
          }
          return { ...learner, preferences: { ...learner.preferences, [input.key]: input.value! } };
        }
        case "tip": {
          const tip = learner.tips.find((candidate) => candidate.ruleId === input.ruleId);
          const rule = copilotTipRule(input.ruleId)!;
          // A rule Mission Control never raised gets `raisedAt` 0: the person saying "I know this"
          // is not a tip raised, so it takes no place in the day's cap or the spacing between tips.
          const next = {
            ...(tip ?? { ruleId: rule.ruleId, raisedAt: 0, text: rule.text, rewritten: false, offers: 1, shownAt: null, dismissedAt: null, learnedAt: null }),
            state: input.state,
            ...(input.state === "learned" ? { learnedAt: now } : { dismissedAt: now }),
          };
          return tip ? replaceTip(learner, next) : { ...learner, tips: [...learner.tips, next] };
        }
        case "connectorGrant": {
          // The person said yes in the inbox to Copilot's first use of this connector (R3.6).
          const grant = { connector: input.connector, grantedAt: now, scope: input.scope ?? "" };
          const others = learner.connectorGrants.filter((existing) => existing.connector !== input.connector);
          if (others.length >= COPILOT_CONNECTOR_GRANTS_MAX) {
            refusal = { ok: false, status: 409, error: `At most ${COPILOT_CONNECTOR_GRANTS_MAX} connector grants are kept. Ask the person to forget one first.` };
            return null;
          }
          message = `Recorded: the person allowed ${input.connector}. Do not ask again unless they forget it.`;
          return { ...learner, connectorGrants: [...others, grant] };
        }
        case "pendingTip": {
          const tip = learner.tips.find((candidate) => candidate.ruleId === input.ruleId && candidate.state === "pending");
          if (!tip) {
            refusal = { ok: false, status: 409, error: `No tip is pending for ${input.ruleId}. pendingTip only rewrites a pending tip; it never creates one.` };
            return null;
          }
          message = "The pending tip now reads your suggestion.";
          return replaceTip(learner, { ...tip, text: input.text, rewritten: true });
        }
      }
    }, now);
    if (!result.ok) return { ok: false, status: 409, error: "Copilot's learner record needs repair; the person can reset it from What Copilot knows about you. Nothing was recorded." };
    if (refusal) return refusal;
    this.announce(pendingCopilotTip(result.learner));
    return { ok: true, message };
  }

  /** Copilot's settings changed (Quiet mode, the daily wake, the teaching level): decide again. */
  settingsChanged(): void {
    this.schedule(COPILOT_TIP_SETTLE_MS);
  }

  /** The record was cleared (Reset state): nothing is pending any more. */
  cleared(): void {
    // A use noticed before the reset belongs to the record that was cleared.
    this.pendingUses = [];
    this.announce(null);
    this.schedule(COPILOT_TIP_SETTLE_MS);
  }
}

function replaceTip(learner: CopilotLearner, tip: CopilotLearner["tips"][number]): CopilotLearner {
  return { ...learner, tips: learner.tips.map((candidate) => candidate.ruleId === tip.ruleId ? tip : candidate) };
}

function replaceLesson(learner: CopilotLearner, lesson: CopilotLearner["lessons"][number]): CopilotLearner {
  return { ...learner, lessons: learner.lessons.map((candidate) => candidate.id === lesson.id ? lesson : candidate) };
}

/** The features a new record's seed counts from the daemon's records (`seed`). */
const SEEDED_FEATURES: ReadonlySet<CopilotFeature> = new Set<CopilotFeature>([
  "task-dispatched", "task-queued", "scout-run", "workflow-bound", "call-sign-set", "resident-launched", "voice-enabled",
]);

/** Pull requests merged from tasks with no Workflow armed. A read failure counts none. */
function prsShippedWithoutWorkflow(): number {
  try {
    const row = openDb().prepare(
      `SELECT COUNT(*) AS n FROM session_work_episodes e JOIN tasks t ON t.session_id = e.session_id
        WHERE e.merged_at IS NOT NULL AND t.workflow_id IS NULL AND t.kind != 'resident'`,
    ).get() as { n: number } | undefined;
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

/** When each ordinary resident run was launched, for a new record's seed. */
function residentLaunchTimes(): number[] {
  try {
    const rows = openDb().prepare(
      `SELECT u.created_at AS at, r.settings_json AS settings FROM resident_runs u
         LEFT JOIN resident_profile_revisions r ON r.profile_id = u.profile_id AND r.revision = u.profile_revision`,
    ).all() as Array<{ at: number; settings: string | null }>;
    return rows.filter((row) => {
      try { return !(JSON.parse(row.settings ?? "{}") as { identity?: { system?: boolean } }).identity?.system; }
      catch { return true; }
    }).map((row) => row.at);
  } catch {
    return [];
  }
}
