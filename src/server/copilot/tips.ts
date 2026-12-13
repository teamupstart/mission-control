import {
  COPILOT_LANDING_WINDOW_MS,
  COPILOT_TIP_REPEAT_MS,
  COPILOT_TIP_SPACING_MS,
  COPILOT_TIP_WINDOW_MS,
  type CopilotFeature,
  type CopilotLearner,
  type CopilotPendingTip,
  type CopilotSettings,
  type CopilotTeachingLevel,
  type CopilotTip,
  type CopilotTipRuleId,
} from "@shared/copilot.ts";

/**
 * Copilot's tip engine: deterministic rules over daemon records and the learner record (R1.7).
 * Pure: nothing here reads a clock, a file or the database, and nothing calls a model. The daemon
 * side (`tip-engine.ts`) gathers `CopilotTipRecords`, runs these, and writes what they decide.
 * See `docs/copilot.md#tips`.
 */

/** The daemon records a rule may read, gathered once per evaluation. Counts and times, never content. */
export interface CopilotTipRecords {
  now: number;
  /** When the oldest question still waiting on the operator was asked, or null with none waiting. */
  oldestWaitingQuestionAt: number | null;
  /** Whether this machine can run voice (Apple silicon on macOS). */
  voicePrerequisitesMet: boolean;
  voiceOn: boolean;
  /** Running sessions of ordinary (non-resident) tasks that have no call sign. */
  liveSessionsWithoutCallSign: number;
  /** Pull requests that merged from tasks with no Workflow armed. */
  prsShippedWithoutWorkflow: number;
  /** Preview flags first seen after Copilot began keeping the learner record, and still off. */
  newPreviewFlagsOff: readonly string[];
  /** A resident is paused on its spend cap right now. */
  residentPausedOnSpendCap: boolean;
}

export interface CopilotTipRule {
  ruleId: CopilotTipRuleId;
  /** What the tip card says until the daily wake rewrites it. */
  text: string;
  /** What Show me sends to Copilot. */
  question: string;
  /** The feature-use counter whose appearance shows the tip landed, or null when none does. */
  landing: CopilotFeature | null;
  fires(records: CopilotTipRecords, learner: CopilotLearner): boolean;
}

const DAY_MS = 86_400_000;
const used = (learner: CopilotLearner, feature: CopilotFeature) => learner.featuresUsed[feature];
/** Some tips wait until the person has dispatched once, so a new user hears about dispatch first. */
const hasDispatched = (learner: CopilotLearner) => used(learner, "task-dispatched") !== undefined;

/** The rules, in priority order: when several fire, the first allowed one is raised. */
export const COPILOT_TIP_RULES: readonly CopilotTipRule[] = [
  {
    ruleId: "first-dispatch",
    text: "You haven't dispatched a task yet. Dispatch hands a piece of work to an agent in its own worktree.",
    question: "How do I dispatch my first task?",
    landing: "task-dispatched",
    fires: (_records, learner) => !hasDispatched(learner),
  },
  {
    ruleId: "backlog-unused",
    text: "You dispatch every task straight away. The backlog lets you queue work and run it later, in order.",
    question: "How does the backlog work, and when should I queue a task instead of dispatching it?",
    landing: "task-queued",
    fires: (_records, learner) => (used(learner, "task-dispatched")?.count ?? 0) >= 3 && used(learner, "task-queued") === undefined,
  },
  {
    ruleId: "inbox-waiting",
    text: "A question has been waiting for you for over half an hour. The inbox collects every question in one place.",
    question: "How do I use the inbox to answer questions from my sessions?",
    landing: "inbox-opened-by-key",
    fires: (records, learner) => records.oldestWaitingQuestionAt !== null
      && records.now - records.oldestWaitingQuestionAt > 30 * 60_000
      && used(learner, "inbox-opened-by-key") === undefined,
  },
  {
    ruleId: "voice-available",
    text: "This Mac can run voice: talk to your sessions and hear their answers without switching windows.",
    question: "How do I turn on voice?",
    landing: "voice-enabled",
    fires: (records) => records.voicePrerequisitesMet && !records.voiceOn,
  },
  {
    ruleId: "call-signs",
    text: "Several sessions are running without call signs. A call sign lets you address a session by voice.",
    question: "What are call signs and how do I set one?",
    landing: "call-sign-set",
    fires: (records) => records.voiceOn && records.liveSessionsWithoutCallSign >= 3,
  },
  {
    ruleId: "workflow-none",
    text: "Your pull requests ship without a Workflow. A Workflow reviews and gates a task's work before it merges.",
    question: "What does a Workflow do, and how do I bind one to a task?",
    landing: "workflow-bound",
    fires: (records, learner) => records.prsShippedWithoutWorkflow >= 5 && used(learner, "workflow-bound") === undefined,
  },
  {
    ruleId: "scout-unused",
    text: "Scouts investigate a question and come back with a report, without changing your code.",
    question: "What is a scout and when should I use one?",
    landing: "scout-run",
    fires: (_records, learner) => hasDispatched(learner) && used(learner, "scout-run") === undefined,
  },
  {
    ruleId: "residents-none",
    text: "Residents are long-running agents, such as Sidekick, that keep an eye on things for you.",
    question: "What are residents, and which one should I start with?",
    landing: "resident-launched",
    fires: (_records, learner) => hasDispatched(learner) && used(learner, "resident-launched") === undefined,
  },
  {
    ruleId: "shortcuts",
    text: "Keyboard shortcuts reach most of Mission Control without the mouse.",
    question: "Which keyboard shortcuts should I learn first?",
    landing: "shortcut-used",
    fires: (records, learner) => {
      const dispatched = used(learner, "task-dispatched");
      // Seven days of activity: dispatching began a week ago and goes on this week.
      if (!dispatched || records.now - dispatched.firstAt < 7 * DAY_MS || records.now - dispatched.lastAt > 7 * DAY_MS) return false;
      const shortcut = used(learner, "shortcut-used");
      return !shortcut || records.now - shortcut.lastAt > 7 * DAY_MS;
    },
  },
  {
    ruleId: "palette",
    text: "The command palette (⌘K) finds any screen, setting or action by name.",
    question: "What can I do from the command palette?",
    landing: "palette-opened",
    fires: (_records, learner) => hasDispatched(learner) && used(learner, "palette-opened") === undefined,
  },
  {
    ruleId: "preview-new",
    text: "This release brought a new preview feature you haven't turned on.",
    question: "Which preview features are new in this release, and what do they do?",
    landing: "preview-enabled",
    fires: (records) => records.newPreviewFlagsOff.length > 0,
  },
  {
    ruleId: "spend-near-cap",
    text: "A resident paused because it reached its spend cap. You can raise the cap or let the window pass.",
    question: "A resident paused on its spend cap. What are my options?",
    landing: null,
    fires: (records) => records.residentPausedOnSpendCap,
  },
];

export function copilotTipRule(ruleId: string): CopilotTipRule | undefined {
  return COPILOT_TIP_RULES.find((rule) => rule.ruleId === ruleId);
}

/** Why no tip may be raised now, or null when one may. The daemon's limits, not the prompt's. */
export function copilotTipLimit(
  learner: CopilotLearner,
  settings: CopilotSettings,
  level: CopilotTeachingLevel,
  now: number,
  loopEnabled: boolean,
): string | null {
  if (!settings.tips.enabled) return "tips are off (Quiet mode)";
  if (!loopEnabled) return "the daily wake is off, which stops tips too";
  if (learner.tips.some((tip) => tip.state === "pending")) return "a tip is already waiting";
  // At Advanced the rate halves: the same number of tips over twice the window, twice as far apart.
  const slow = level === "advanced" ? 2 : 1;
  const raised = learner.tips.map((tip) => tip.raisedAt);
  const recent = raised.filter((at) => now - at < COPILOT_TIP_WINDOW_MS * slow).length;
  if (recent >= settings.tips.perDay) return `at most ${settings.tips.perDay} a ${slow === 2 ? "two days" : "day"}`;
  const latest = raised.length ? Math.max(...raised) : null;
  if (latest !== null && now - latest < COPILOT_TIP_SPACING_MS * slow) return "too soon after the last tip";
  return null;
}

/** Whether `rule` may be raised now, judged on its own history: never learned, dismissed or recent. */
export function copilotTipRuleAllowed(rule: CopilotTipRule, learner: CopilotLearner, level: CopilotTeachingLevel, now: number): boolean {
  // At Expert, only what is new in this release.
  if (level === "expert" && rule.ruleId !== "preview-new") return false;
  const tip = learner.tips.find((candidate) => candidate.ruleId === rule.ruleId);
  if (!tip) return true;
  if (tip.state === "learned" || tip.state === "dismissed" || tip.state === "pending") return false;
  if (now - tip.raisedAt < COPILOT_TIP_REPEAT_MS) return false;
  // A tip that did not land is offered once more, then never again.
  return tip.offers < 2;
}

/** The rule to raise now, or null. */
export function nextCopilotTip(
  records: CopilotTipRecords,
  learner: CopilotLearner,
  settings: CopilotSettings,
  level: CopilotTeachingLevel,
  loopEnabled: boolean,
): CopilotTipRule | null {
  if (copilotTipLimit(learner, settings, level, records.now, loopEnabled) !== null) return null;
  for (const rule of COPILOT_TIP_RULES) {
    if (!copilotTipRuleAllowed(rule, learner, level, records.now)) continue;
    if (rule.fires(records, learner)) return rule;
  }
  return null;
}

/** The learner record with `rule` raised as the pending tip. */
export function withRaisedTip(learner: CopilotLearner, rule: CopilotTipRule, now: number): CopilotLearner {
  const previous = learner.tips.find((tip) => tip.ruleId === rule.ruleId);
  const tip: CopilotTip = {
    ruleId: rule.ruleId,
    state: "pending",
    raisedAt: now,
    text: rule.text,
    rewritten: false,
    offers: (previous?.offers ?? 0) + 1,
    shownAt: null,
    dismissedAt: null,
    learnedAt: null,
  };
  return { ...learner, tips: [...learner.tips.filter((candidate) => candidate.ruleId !== rule.ruleId), tip] };
}

/**
 * The learner record with every lesson and tip whose sign appeared moved to `learned`: its
 * feature-use counter was last seen after it was taught or raised, within 14 days. Null when
 * nothing landed.
 */
export function withLandedLessons(learner: CopilotLearner, now: number): CopilotLearner | null {
  let changed = false;
  const landed = (feature: CopilotFeature | null, since: number): boolean => {
    if (!feature) return false;
    const use = learner.featuresUsed[feature];
    return !!use && use.lastAt >= since && use.lastAt - since <= COPILOT_LANDING_WINDOW_MS;
  };
  const tips = learner.tips.map((tip) => {
    if (tip.state !== "pending" && tip.state !== "shown") return tip;
    if (!landed(copilotTipRule(tip.ruleId)?.landing ?? null, tip.raisedAt)) return tip;
    changed = true;
    return { ...tip, state: "learned" as const, learnedAt: now };
  });
  const lessons = learner.lessons.map((lesson) => {
    // A lesson offered again lands within 14 days of either offer.
    if (lesson.state !== "taught") return lesson;
    if (!landed(lesson.feature, lesson.taughtAt) && !(lesson.offeredAgainAt !== null && landed(lesson.feature, lesson.offeredAgainAt))) return lesson;
    changed = true;
    return { ...lesson, state: "learned" as const, updatedAt: now };
  });
  return changed ? { ...learner, tips, lessons } : null;
}

/**
 * The learner record with a pending tip retired as `shown` once its rule no longer fires (the
 * question was answered, the resident resumed) or no longer exists, so a card that is no longer
 * true neither stays in the console nor blocks every later tip. `silenced` (Quiet mode, or the
 * daily wake off) retires it too: no tip shows while tips are off. At Expert only a preview tip
 * stays, as only one is raised there. Null when nothing changed.
 */
export function withStalePendingRetired(
  learner: CopilotLearner,
  records: CopilotTipRecords,
  silenced = false,
  level: CopilotTeachingLevel = "beginner",
): CopilotLearner | null {
  let changed = false;
  const tips = learner.tips.map((tip) => {
    if (tip.state !== "pending") return tip;
    const rule = copilotTipRule(tip.ruleId);
    const allowed = level !== "expert" || tip.ruleId === "preview-new";
    if (!silenced && allowed && rule && rule.fires(records, learner)) return tip;
    changed = true;
    return { ...tip, state: "shown" as const, shownAt: records.now };
  });
  return changed ? { ...learner, tips } : null;
}

/** The tip waiting in the console, or null. */
export function pendingCopilotTip(learner: CopilotLearner): CopilotPendingTip | null {
  const tip = learner.tips.find((candidate) => candidate.state === "pending");
  const rule = tip && copilotTipRule(tip.ruleId);
  if (!tip || !rule) return null;
  return { ruleId: rule.ruleId, text: tip.text, question: rule.question, raisedAt: tip.raisedAt, rewritten: tip.rewritten };
}
