import assert from "node:assert/strict";
import test from "node:test";

import { ACHIEVEMENTS, LADDERS, type AchievementsView } from "../src/shared/achievements.ts";
import {
  JUST_NOW_MS,
  achievementAnchorId,
  achievementsModel,
  ladderModel,
  ladderPosition,
  railFill,
  stationModels,
  tierLabel,
  unlockWhen,
} from "../src/web/achievements/model.ts";

// The Career track's numbers: what "n of m earned" counts, what each date line says, how the
// level gates and the next stop read, and where a ladder's ticks sit.

const ENABLED_AT = Date.UTC(2026, 10, 28, 12);
const NOW = Date.UTC(2026, 11, 6, 12);
const FLAGS_OFF = { enableAll: false, overrides: {} };

function view(overrides: Partial<AchievementsView> = {}): AchievementsView {
  return {
    enabled: true,
    level: 0,
    unlocks: [],
    ladders: {},
    batches: [],
    firstEnabledAt: ENABLED_AT,
    tourActive: false,
    awayDigestWaiting: false,
    ...overrides,
  };
}

const context = { flags: FLAGS_OFF, pipelineIntegration: false, voice: false, now: NOW };

test("the header counts the unlocks on offer, never a fixed total", () => {
  const empty = achievementsModel(view(), context);
  const tiers = LADDERS.reduce((sum, ladder) => sum + ladder.tiers.length, 0);
  // First pipeline is hidden while the pipeline integration is not offered.
  assert.equal(empty.total, ACHIEVEMENTS.length - 1 + tiers);
  assert.equal(empty.earned, 0);
  const firstTime = empty.groups.find((group) => group.id === "first-time")!;
  assert.ok(!firstTime.items.some((item) => item.def.id === "first-pipeline"));
  // Offered, it is listed with the feature tag that gates it, and the total grows by one.
  const offered = achievementsModel(view(), { ...context, pipelineIntegration: true });
  assert.equal(offered.total, empty.total + 1);
  const pipeline = offered.groups[0]!.items.find((item) => item.def.id === "first-pipeline")!;
  assert.equal(pipeline.featureTag, "Pipeline integration");

  const some = achievementsModel(view({
    level: 1,
    unlocks: [
      { key: "first-ship", unlockedAt: ENABLED_AT, source: "backfill" },
      { key: "prs-shipped:1", unlockedAt: ENABLED_AT, source: "backfill" },
      { key: "prs-shipped:10", unlockedAt: ENABLED_AT, source: "backfill" },
      { key: "first-chat", unlockedAt: NOW - 60_000, source: "live" },
    ],
    ladders: { "prs-shipped": 37 },
  }), context);
  assert.equal(some.earned, 4);
  assert.equal(some.tiersEarned, 2);
  assert.equal(some.groups.find((group) => group.id === "first-time")!.earned, 2);
});

test("groups come in page order with the copy that supersedes the draft deck", () => {
  const model = achievementsModel(view(), context);
  assert.deepEqual(model.groups.map((group) => group.title), ["First time per task kind", "Discovery", "Craft"]);
  assert.equal(
    model.groups.find((group) => group.id === "discovery")!.blurb,
    "Each one teaches a feature. Some count only your own action; the how-to says which.",
  );
});

test("an item says what you did once unlocked, and how to unlock it while locked", () => {
  const model = achievementsModel(view({
    unlocks: [{ key: "line-by-line", unlockedAt: NOW - 2 * 24 * 3600_000, source: "live" }],
  }), context);
  const items = model.groups.flatMap((group) => group.items);
  const line = items.find((item) => item.def.id === "line-by-line")!;
  assert.equal(line.text, "You sent a line comment from the files viewer.");
  assert.equal(line.when, "4 Dec");
  const chat = items.find((item) => item.def.id === "first-chat")!;
  assert.equal(chat.text, "Complete a chat task.");
  assert.equal(chat.when, "Locked");
});

test("Call sign, Speak up and All stations tell you to turn Voice on first while it is off", () => {
  const off = achievementsModel(view(), context).groups.flatMap((group) => group.items);
  const on = achievementsModel(view(), { ...context, voice: true }).groups.flatMap((group) => group.items);
  for (const id of ["call-sign", "speak-up", "all-stations"]) {
    assert.match(off.find((item) => item.def.id === id)!.text, /^Turn on Voice addressing/);
    assert.doesNotMatch(on.find((item) => item.def.id === id)!.text, /Voice addressing/);
    // Untagged either way: voice achievements are never hidden or marked as a preview.
    assert.equal(off.find((item) => item.def.id === id)!.featureTag, null);
  }
});

test("dates: backfilled unlocks say Before the enable day, live ones Just now or their day", () => {
  assert.equal(unlockWhen(null, ENABLED_AT, NOW), "Locked");
  assert.equal(unlockWhen({ key: "x", unlockedAt: ENABLED_AT + 5000, source: "backfill" }, ENABLED_AT, NOW), "Before 28 Nov");
  // With no enable stamp, the unlock's own time stands in.
  assert.equal(unlockWhen({ key: "x", unlockedAt: ENABLED_AT, source: "backfill" }, null, NOW), "Before 28 Nov");
  assert.equal(unlockWhen({ key: "x", unlockedAt: NOW - JUST_NOW_MS + 1000, source: "live" }, ENABLED_AT, NOW), "Just now");
  assert.equal(unlockWhen({ key: "x", unlockedAt: NOW - JUST_NOW_MS - 1000, source: "live" }, ENABLED_AT, NOW), "6 Dec");
  // A day in another year names the year.
  assert.equal(unlockWhen({ key: "x", unlockedAt: Date.UTC(2025, 2, 3, 12), source: "live" }, ENABLED_AT, NOW), "3 Mar 2025");
});

test("stations list the gates in plan.md, with ladder progress, and the next stop follows the level", () => {
  const unlocked = new Set(["first-ship", "three-at-once", "on-the-calendar", "prs-shipped:50"]);
  const stations = stationModels(2, unlocked, { "prs-shipped": 61 }, false);
  assert.deepEqual(stations.map((station) => station.state), ["done", "done", "current", "next", "future", "future"]);
  assert.deepEqual(stations.map((station) => station.gates.map((gate) => gate.label)), [
    [],
    ["First ship"],
    ["Three at once", "PRs shipped · 50", "On the calendar"],
    ["Ten at once", "PRs shipped · 250", "Standing orders"],
    ["Command deck", "Your own resident", "Workflow author"],
    ["Ensembles run · 5", "All stations", "Spoken messages · 500", "Cross-repository ship"],
  ]);
  const fleet = stations[3]!;
  const prs = fleet.gates.find((gate) => gate.key === "prs-shipped:250")!;
  assert.deepEqual(prs.progress, { value: 61, tier: 250 });
  assert.equal(prs.how, "189 more to reach 250: merged pull requests opened from Mission Control sessions.");
  assert.equal(fleet.gates[0]!.how, "Have ten sessions working at the same moment.");

  const model = achievementsModel(view({ level: 2, unlocks: [...unlocked].map((key) => ({ key, unlockedAt: NOW, source: "live" as const })), ladders: { "prs-shipped": 61 } }), context);
  assert.equal(model.next?.level.name, "Fleet");
  // Two whole levels and a sliver of the third: 61/250 of one gate out of three, of five spans.
  assert.ok(Math.abs(model.railFill - ((2 + 61 / 250 / 3) / 5) * 100) < 1e-9);

  // At level 4, Maestro is the next stop; its voice gate says to turn Voice on first while the
  // preview is off, and its Spoken messages gate counts toward 500.
  const orchestrator = achievementsModel(view({ level: 4, ladders: { "spoken-messages": 120, "ensembles-run": 5 } }), context);
  assert.equal(orchestrator.next?.level.name, "Maestro");
  const gate = (key: string) => orchestrator.next!.gates.find((candidate) => candidate.key === key)!;
  assert.match(gate("all-stations").how, /^Turn on Voice addressing in Settings > Feature flags first\. Then, within 15 minutes/);
  assert.deepEqual(gate("spoken-messages:500").progress, { value: 120, tier: 500 });
  assert.equal(gate("spoken-messages:500").how, "380 more to reach 500: messages you spoke that were delivered to an agent.");
  const voiceOn = stationModels(4, new Set(), {}, true)[5]!.gates.find((candidate) => candidate.key === "all-stations")!;
  assert.match(voiceOn.how, /^Within 15 minutes, speak to three residents/);
  // Four whole spans of five, plus Maestro's share: Ensembles run at its tier, 120/500 spoken.
  assert.ok(Math.abs(orchestrator.railFill - ((4 + (1 + 120 / 500) / 4) / 5) * 100) < 1e-9);

  const top = achievementsModel(view({ level: 5 }), context);
  assert.equal(top.next, null);
  assert.equal(railFill(5, top.stations), 100);
});

test("ladder ticks are log-spaced, labelled, and mark the tiers a level needs", () => {
  assert.equal(ladderPosition(0, 1000), 0);
  assert.equal(ladderPosition(1000, 1000), 100);
  assert.ok(ladderPosition(1, 1000) > 5, "the first tier is not crushed against the start");
  assert.equal(tierLabel(50), "50");
  assert.equal(tierLabel(1000), "1k");
  assert.equal(tierLabel(2500), "2.5k");
  const prs = ladderModel(LADDERS.find((ladder) => ladder.id === "prs-shipped")!, 37);
  assert.equal(prs.next, 50);
  assert.equal(prs.reachedTiers, 2);
  assert.deepEqual(prs.ticks.filter((tick) => tick.gatesLevel !== null).map((tick) => [tick.threshold, tick.gatesLevel]), [[50, 2], [250, 3]]);
  const done = ladderModel(LADDERS.find((ladder) => ladder.id === "ensembles-run")!, 80);
  assert.equal(done.next, null);
  assert.equal(done.fill, 100);
});

test("a View link's item resolves to the element that draws it", () => {
  assert.equal(achievementAnchorId("first-chat"), "achievement-first-chat");
  // A ladder tier scrolls to its ladder's card.
  assert.equal(achievementAnchorId("prs-shipped:50"), "achievement-ladder-prs-shipped");
});
