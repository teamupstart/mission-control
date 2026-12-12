import assert from "node:assert/strict";
import test from "node:test";
import {
  COPILOT_TEACHING_LEVELS,
  COPILOT_TEACHING_THRESHOLDS,
  COPILOT_TIP_RULE_IDS,
  copilotDailyWakeAt,
  copilotLessonId,
  copilotSettings,
  copilotTeachingLevel,
  CopilotRecordLearningInputSchema,
  type CopilotLearner,
  type CopilotSettings,
} from "../src/shared/copilot.ts";
import {
  COPILOT_TIP_RULES,
  copilotTipLimit,
  copilotTipRule,
  copilotTipRuleAllowed,
  nextCopilotTip,
  pendingCopilotTip,
  withLandedLessons,
  withRaisedTip,
  withStalePendingRetired,
  type CopilotTipRecords,
} from "../src/server/copilot/tips.ts";
import { emptyCopilotLearner, withFeatureUse } from "../src/server/copilot/learner.ts";
import { LEVELS } from "../src/shared/achievements.ts";

// Copilot's tip engine (Phase 4 of `docs/plans/copilot/`): every rule's predicate, the limits the
// daemon enforces on a fake clock, no-repeat and dismissal, landing, and the teaching level.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);

const quiet = (now = T0): CopilotTipRecords => ({
  now,
  oldestWaitingQuestionAt: null,
  voicePrerequisitesMet: false,
  voiceOn: false,
  liveSessionsWithoutCallSign: 0,
  prsShippedWithoutWorkflow: 0,
  newPreviewFlagsOff: [],
  residentPausedOnSpendCap: false,
});
const on: CopilotSettings = copilotSettings(undefined);
const learnerWith = (...features: Array<[Parameters<typeof withFeatureUse>[1], number, number?]>): CopilotLearner =>
  features.reduce((learner, [feature, at, count]) => withFeatureUse(learner, feature, at, count), emptyCopilotLearner(T0 - 30 * DAY));
const dispatched = (count = 1, at = T0 - DAY) => learnerWith(["task-dispatched", at, count]);
const rule = (id: string) => copilotTipRule(id)!;
const fires = (id: string, records: CopilotTipRecords, learner: CopilotLearner) => rule(id).fires(records, learner);

test("every tip rule id has exactly one rule, in the registry's order", () => {
  assert.deepEqual(COPILOT_TIP_RULES.map((r) => r.ruleId), [...COPILOT_TIP_RULE_IDS]);
  for (const r of COPILOT_TIP_RULES) {
    assert.ok(r.text.length > 0 && r.text.length <= 280, r.ruleId);
    assert.ok(r.question.endsWith("?"), `${r.ruleId} asks a question`);
  }
});

test("first-dispatch fires until a task is dispatched", () => {
  assert.equal(fires("first-dispatch", quiet(), emptyCopilotLearner(T0)), true);
  assert.equal(fires("first-dispatch", quiet(), dispatched()), false);
});

test("backlog-unused fires after three dispatches with nothing ever queued", () => {
  assert.equal(fires("backlog-unused", quiet(), dispatched(2)), false);
  assert.equal(fires("backlog-unused", quiet(), dispatched(3)), true);
  assert.equal(fires("backlog-unused", quiet(), withFeatureUse(dispatched(3), "task-queued", T0)), false);
});

test("inbox-waiting fires on a question older than half an hour, until the inbox is opened by key", () => {
  const waiting = { ...quiet(), oldestWaitingQuestionAt: T0 - 31 * 60_000 };
  assert.equal(fires("inbox-waiting", waiting, emptyCopilotLearner(T0)), true);
  assert.equal(fires("inbox-waiting", { ...quiet(), oldestWaitingQuestionAt: T0 - 29 * 60_000 }, emptyCopilotLearner(T0)), false);
  assert.equal(fires("inbox-waiting", quiet(), emptyCopilotLearner(T0)), false);
  assert.equal(fires("inbox-waiting", waiting, learnerWith(["inbox-opened-by-key", T0])), false);
});

test("voice-available needs the prerequisites and voice off; call-signs needs voice on and three unnamed sessions", () => {
  const learner = emptyCopilotLearner(T0);
  assert.equal(fires("voice-available", { ...quiet(), voicePrerequisitesMet: true }, learner), true);
  assert.equal(fires("voice-available", { ...quiet(), voicePrerequisitesMet: true, voiceOn: true }, learner), false);
  assert.equal(fires("voice-available", quiet(), learner), false);
  assert.equal(fires("call-signs", { ...quiet(), voiceOn: true, liveSessionsWithoutCallSign: 3 }, learner), true);
  assert.equal(fires("call-signs", { ...quiet(), voiceOn: true, liveSessionsWithoutCallSign: 2 }, learner), false);
  assert.equal(fires("call-signs", { ...quiet(), liveSessionsWithoutCallSign: 5 }, learner), false);
});

test("workflow-none fires after five pull requests shipped without a Workflow, until one is bound", () => {
  assert.equal(fires("workflow-none", { ...quiet(), prsShippedWithoutWorkflow: 5 }, emptyCopilotLearner(T0)), true);
  assert.equal(fires("workflow-none", { ...quiet(), prsShippedWithoutWorkflow: 4 }, emptyCopilotLearner(T0)), false);
  assert.equal(fires("workflow-none", { ...quiet(), prsShippedWithoutWorkflow: 9 }, learnerWith(["workflow-bound", T0])), false);
});

test("scout-unused, residents-none and palette wait for a first dispatch, then fire until used", () => {
  for (const [id, feature] of [["scout-unused", "scout-run"], ["residents-none", "resident-launched"], ["palette", "palette-opened"]] as const) {
    assert.equal(fires(id, quiet(), emptyCopilotLearner(T0)), false, `${id} waits for a dispatch`);
    assert.equal(fires(id, quiet(), dispatched()), true, `${id} fires after one`);
    assert.equal(fires(id, quiet(), withFeatureUse(dispatched(), feature, T0)), false, `${id} stops once ${feature} is seen`);
  }
});

test("shortcuts fires after a week of activity with no shortcut in the last week", () => {
  const week = learnerWith(["task-dispatched", T0 - 8 * DAY], ["task-dispatched", T0 - DAY]);
  assert.equal(fires("shortcuts", quiet(), week), true);
  assert.equal(fires("shortcuts", quiet(), learnerWith(["task-dispatched", T0 - 3 * DAY])), false, "less than a week");
  assert.equal(fires("shortcuts", quiet(), learnerWith(["task-dispatched", T0 - 20 * DAY])), false, "not active this week");
  assert.equal(fires("shortcuts", quiet(), withFeatureUse(week, "shortcut-used", T0 - 2 * DAY)), false);
  assert.equal(fires("shortcuts", quiet(), withFeatureUse(week, "shortcut-used", T0 - 8 * DAY)), true);
});

test("preview-new fires on a new preview flag still off; spend-near-cap on a paused resident", () => {
  assert.equal(fires("preview-new", { ...quiet(), newPreviewFlagsOff: ["something"] }, emptyCopilotLearner(T0)), true);
  assert.equal(fires("preview-new", quiet(), emptyCopilotLearner(T0)), false);
  assert.equal(fires("spend-near-cap", { ...quiet(), residentPausedOnSpendCap: true }, emptyCopilotLearner(T0)), true);
  assert.equal(fires("spend-near-cap", quiet(), emptyCopilotLearner(T0)), false);
  assert.equal(rule("spend-near-cap").landing, null);
});

test("the limits: Quiet mode, the daily wake off, one pending at a time", () => {
  const learner = emptyCopilotLearner(T0);
  assert.equal(copilotTipLimit(learner, on, "beginner", T0, true), null);
  assert.match(copilotTipLimit(learner, copilotSettings({ tips: { enabled: false } }), "beginner", T0, true)!, /Quiet mode/);
  assert.match(copilotTipLimit(learner, on, "beginner", T0, false)!, /daily wake is off/);
  const pending = withRaisedTip(learner, rule("first-dispatch"), T0 - 10 * HOUR);
  assert.match(copilotTipLimit(pending, on, "beginner", T0, true)!, /already waiting/);
  assert.equal(nextCopilotTip(quiet(), pending, on, "beginner", true), null);
});

test("a pending tip that stops being true is retired as shown, so it no longer blocks the next tip", () => {
  const asked = { ...quiet(), oldestWaitingQuestionAt: T0 - HOUR };
  const pending = withRaisedTip(dispatched(), rule("inbox-waiting"), T0 - 5 * HOUR);
  assert.equal(withStalePendingRetired(pending, asked), null, "still true: kept");
  // The question was answered with the mouse, so the inbox was never opened by key.
  const retired = withStalePendingRetired(pending, quiet())!;
  const tip = retired.tips.find((candidate) => candidate.ruleId === "inbox-waiting")!;
  assert.equal(tip.state, "shown");
  assert.equal(tip.shownAt, T0);
  assert.equal(pendingCopilotTip(retired), null);
  assert.equal(nextCopilotTip(quiet(), retired, on, "beginner", true)?.ruleId, "scout-unused");
  // spend-near-cap has no landing: the resident resuming retires it too.
  const paused = withRaisedTip(dispatched(), rule("spend-near-cap"), T0 - 5 * HOUR);
  assert.equal(withStalePendingRetired(paused, quiet())!.tips.at(-1)!.state, "shown");
});

test("at Expert a waiting tip that is not a preview tip is retired; a preview tip stays", () => {
  const pending = withRaisedTip(emptyCopilotLearner(T0), rule("first-dispatch"), T0 - HOUR);
  assert.equal(withStalePendingRetired(pending, quiet(), false, "beginner"), null);
  assert.equal(withStalePendingRetired(pending, quiet(), false, "expert")!.tips[0]!.state, "shown");
  const preview = withRaisedTip(emptyCopilotLearner(T0), rule("preview-new"), T0 - HOUR);
  assert.equal(withStalePendingRetired(preview, { ...quiet(), newPreviewFlagsOff: ["some-flag"] }, false, "expert"), null);
});

test("lesson ids: ASCII topics keep their slug; topics in another script stay distinct", () => {
  assert.equal(copilotLessonId("The backlog"), "the-backlog");
  assert.equal(copilotLessonId("Café setup"), "cafe-setup");
  assert.notEqual(copilotLessonId("快捷键"), copilotLessonId("工作流"));
  assert.notEqual(copilotLessonId("Git 快捷键"), copilotLessonId("Git 工作流"));
  assert.equal(copilotLessonId("快捷键"), copilotLessonId("快捷键"), "stable");
  for (const topic of ["快捷键", "Git 工作流", "x".repeat(80) + " 工作流"]) assert.match(copilotLessonId(topic), /^[a-z0-9][a-z0-9-]{0,79}$/);
});

test("the limits on a fake clock: two a day, four hours apart, and one a day when set to 1", () => {
  const shown = (learner: CopilotLearner, id: string, at: number) => {
    const raised = withRaisedTip(learner, rule(id), at);
    return { ...raised, tips: raised.tips.map((tip) => tip.ruleId === id ? { ...tip, state: "shown" as const, shownAt: at } : tip) };
  };
  let learner = shown(emptyCopilotLearner(T0 - DAY), "voice-available", T0);
  assert.match(copilotTipLimit(learner, on, "beginner", T0 + 3 * HOUR, true)!, /too soon/);
  assert.equal(copilotTipLimit(learner, on, "beginner", T0 + 4 * HOUR, true), null);
  learner = shown(learner, "palette", T0 + 4 * HOUR);
  assert.match(copilotTipLimit(learner, on, "beginner", T0 + 9 * HOUR, true)!, /at most 2 a day/);
  assert.equal(copilotTipLimit(learner, on, "beginner", T0 + DAY + 1, true), null);
  const once = copilotSettings({ tips: { perDay: 1 } });
  assert.match(copilotTipLimit(shown(emptyCopilotLearner(T0), "palette", T0), once, "beginner", T0 + 5 * HOUR, true)!, /at most 1 a day/);
});

test("Advanced halves the rate; Expert hears only what is new in this release", () => {
  const raised = withRaisedTip(emptyCopilotLearner(T0 - DAY), rule("palette"), T0);
  const learner = { ...raised, tips: raised.tips.map((tip) => ({ ...tip, state: "shown" as const })) };
  assert.equal(copilotTipLimit(learner, on, "intermediate", T0 + 5 * HOUR, true), null);
  assert.match(copilotTipLimit(learner, on, "advanced", T0 + 5 * HOUR, true)!, /too soon/);
  assert.equal(copilotTipLimit(learner, on, "advanced", T0 + 8 * HOUR, true), null);
  const twice = withRaisedTip(learner, rule("voice-available"), T0 + 8 * HOUR);
  const both = { ...twice, tips: twice.tips.map((tip) => ({ ...tip, state: "shown" as const })) };
  assert.match(copilotTipLimit(both, on, "advanced", T0 + 30 * HOUR, true)!, /two days/);
  assert.equal(copilotTipLimit(both, on, "intermediate", T0 + 30 * HOUR, true), null);

  const fresh = emptyCopilotLearner(T0);
  assert.equal(nextCopilotTip(quiet(), fresh, on, "expert", true), null, "first-dispatch is not new");
  assert.equal(nextCopilotTip({ ...quiet(), newPreviewFlagsOff: ["x"] }, fresh, on, "expert", true)?.ruleId, "preview-new");
  assert.equal(nextCopilotTip(quiet(), fresh, on, "beginner", true)?.ruleId, "first-dispatch");
});

test("a dismissed or learned rule never fires again; a shown one waits 14 days and is offered at most twice", () => {
  const base = emptyCopilotLearner(T0 - DAY);
  const withState = (state: "shown" | "learned" | "dismissed", offers = 1) => {
    const raised = withRaisedTip(base, rule("first-dispatch"), T0);
    return { ...raised, tips: raised.tips.map((tip) => ({ ...tip, state, offers })) };
  };
  for (const state of ["learned", "dismissed"] as const) {
    assert.equal(copilotTipRuleAllowed(rule("first-dispatch"), withState(state), "beginner", T0 + 100 * DAY), false, state);
  }
  assert.equal(copilotTipRuleAllowed(rule("first-dispatch"), withState("shown"), "beginner", T0 + 13 * DAY), false);
  assert.equal(copilotTipRuleAllowed(rule("first-dispatch"), withState("shown"), "beginner", T0 + 14 * DAY), true);
  assert.equal(copilotTipRuleAllowed(rule("first-dispatch"), withState("shown", 2), "beginner", T0 + 60 * DAY), false);
  const again = withRaisedTip(withState("shown"), rule("first-dispatch"), T0 + 15 * DAY);
  assert.equal(again.tips.find((tip) => tip.ruleId === "first-dispatch")!.offers, 2);
  // A dismissed rule is skipped and the next firing rule is raised in its place.
  const next = nextCopilotTip({ ...quiet(T0 + 100 * DAY), voicePrerequisitesMet: true }, withState("dismissed"), on, "beginner", true);
  assert.equal(next?.ruleId, "voice-available");
});

test("landing: a counter seen after teaching, within 14 days, moves the lesson or tip to learned", () => {
  const base = withRaisedTip(emptyCopilotLearner(T0 - DAY), rule("palette"), T0);
  assert.equal(withLandedLessons(base, T0), null, "nothing landed yet");
  const within = withLandedLessons(withFeatureUse(base, "palette-opened", T0 + 13 * DAY), T0 + 13 * DAY)!;
  assert.equal(within.tips[0]!.state, "learned");
  assert.equal(withLandedLessons(withFeatureUse(base, "palette-opened", T0 + 15 * DAY), T0 + 15 * DAY), null, "after 14 days it does not count");
  assert.equal(withLandedLessons(withFeatureUse(base, "palette-opened", T0 - HOUR), T0), null, "a use before teaching does not count");

  const lesson = {
    ...emptyCopilotLearner(T0 - DAY),
    lessons: [{ id: "the-backlog", topic: "The backlog", state: "taught" as const, taughtAt: T0, updatedAt: T0, evidence: "", feature: "task-queued" as const, offeredAgainAt: null }],
  };
  assert.equal(withLandedLessons(withFeatureUse(lesson, "task-queued", T0 + DAY), T0 + DAY)!.lessons[0]!.state, "learned");
  assert.equal(withLandedLessons(withFeatureUse(lesson, "task-queued", T0 + 20 * DAY), T0 + 20 * DAY), null);
  // Offered again on day 16: a use within 14 days of that second offer lands it.
  const reoffered = { ...lesson, lessons: [{ ...lesson.lessons[0]!, offeredAgainAt: T0 + 16 * DAY }] };
  assert.equal(withLandedLessons(withFeatureUse(reoffered, "task-queued", T0 + 20 * DAY), T0 + 20 * DAY)!.lessons[0]!.state, "learned");
  assert.equal(withLandedLessons(withFeatureUse(reoffered, "task-queued", T0 + 31 * DAY), T0 + 31 * DAY), null);
});

test("pendingCopilotTip carries the rule's question and the tip's own text", () => {
  const raised = withRaisedTip(emptyCopilotLearner(T0), rule("first-dispatch"), T0);
  assert.deepEqual(pendingCopilotTip(raised), {
    ruleId: "first-dispatch", text: rule("first-dispatch").text, question: "How do I dispatch my first task?", raisedAt: T0, rewritten: false,
  });
  assert.equal(pendingCopilotTip(emptyCopilotLearner(T0)), null);
});

test("pendingTip input is refused past 280 characters", () => {
  const ok = CopilotRecordLearningInputSchema.safeParse({ kind: "pendingTip", ruleId: "palette", text: "x".repeat(280) });
  assert.equal(ok.success, true);
  const long = CopilotRecordLearningInputSchema.safeParse({ kind: "pendingTip", ruleId: "palette", text: "x".repeat(281) });
  assert.equal(long.success, false);
  const evidence = CopilotRecordLearningInputSchema.safeParse({ kind: "lesson", state: "taught", topic: "Dispatch", evidence: "y".repeat(121) });
  assert.equal(evidence.success, false, "evidence is at most 120 characters");
});

test("teaching level: every threshold, no data, and a pin", () => {
  assert.equal(LEVELS.length, 6, "the achievements ladder this table maps is 0 to 5");
  assert.equal(copilotTeachingLevel(null), "beginner");
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((level) => copilotTeachingLevel(level)), ["beginner", "beginner", "intermediate", "advanced", "expert", "expert"]);
  assert.deepEqual(COPILOT_TEACHING_THRESHOLDS.map((t) => t.level), [...COPILOT_TEACHING_LEVELS]);
  for (const pinned of COPILOT_TEACHING_LEVELS) {
    assert.equal(copilotTeachingLevel(4, pinned), pinned);
    assert.equal(copilotTeachingLevel(null, pinned), pinned);
  }
});

test("the daily wake time: once a calendar day, at the chosen time, moved forward when missed", () => {
  const at = (iso: string) => Date.parse(iso);
  // The last wake ran at 08:30 UTC; the loop's own next wake is a day later.
  const lastTurn = at("2026-12-07T08:30:00Z");
  assert.equal(copilotDailyWakeAt("09:00", "UTC", lastTurn + DAY, lastTurn), at("2026-12-08T09:00:00Z"));
  // A wake already missed (the daemon was down) moves to the next 09:00 from now.
  assert.equal(copilotDailyWakeAt("09:00", "UTC", lastTurn + DAY, at("2026-12-09T10:00:00Z")), at("2026-12-10T09:00:00Z"));
  // A turn late in the evening still wakes the next morning, and a wake just run waits a day.
  const late = at("2026-12-07T22:00:00Z");
  assert.equal(copilotDailyWakeAt("09:00", "UTC", late + DAY, late), at("2026-12-08T09:00:00Z"));
  const woke = at("2026-12-07T09:00:30Z");
  assert.equal(copilotDailyWakeAt("09:00", "UTC", woke + DAY, woke), at("2026-12-08T09:00:00Z"));
  // A night turn wakes at the time that same morning; Copilot choosing two days is honored.
  const night = at("2026-12-07T02:00:00Z");
  assert.equal(copilotDailyWakeAt("09:00", "UTC", night + DAY, night), at("2026-12-07T09:00:00Z"));
  assert.equal(copilotDailyWakeAt("09:00", "UTC", lastTurn + 2 * DAY, lastTurn), at("2026-12-09T09:00:00Z"));
});
