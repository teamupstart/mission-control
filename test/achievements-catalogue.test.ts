import assert from "node:assert/strict";
import test from "node:test";
import {
  ACHIEVEMENTS,
  ALL_UNLOCK_KEYS,
  LADDERS,
  LEVELS,
  achievementAvailable,
  computeLevel,
  parseTierKey,
  tierKeysReached,
  unlockKey,
} from "../src/shared/achievements.ts";
import { FEATURE_FLAGS_DEFAULTS } from "../src/shared/feature-flags.ts";
import { ACHIEVEMENTS_FLAG_ID, FEATURE_FLAGS } from "../src/shared/feature-flag-registry.ts";
import { isAchievementOperator } from "../src/server/achievements/actors.ts";

// The built-in catalogue exactly as docs/plans/achievements/plan.md lists it: 39 one-offs, 6
// ladders with 36 tiers, and five levels gated by specific achievements.

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

test("the catalogue holds 39 one-offs and 6 ladders with 36 tiers, 75 unlocks, under unique kebab-case ids", () => {
  assert.equal(ACHIEVEMENTS.length, 39);
  assert.equal(LADDERS.length, 6);
  assert.equal(LADDERS.reduce((sum, ladder) => sum + ladder.tiers.length, 0), 36);
  assert.equal(ALL_UNLOCK_KEYS.length, 75);
  assert.equal(new Set(ALL_UNLOCK_KEYS).size, 75);
  const ids = [...ACHIEVEMENTS.map((def) => def.id), ...LADDERS.map((ladder) => ladder.id)];
  assert.equal(new Set(ids).size, ids.length, "one-off and ladder ids share one namespace");
  for (const id of ids) assert.match(id, KEBAB);
  const inGroup = (group: string) => ACHIEVEMENTS.filter((def) => def.group === group).length;
  assert.equal(inGroup("first-time"), 8);
  assert.equal(inGroup("discovery"), 23);
  assert.equal(inGroup("craft"), 8);
});

test("every ladder's tiers are exactly the plan's", () => {
  assert.deepEqual(Object.fromEntries(LADDERS.map((ladder) => [ladder.id, ladder.tiers])), {
    "prs-shipped": [1, 10, 50, 100, 250, 500, 1000, 2500, 5000],
    "tasks-completed": [1, 10, 50, 100, 500, 1000],
    "plans-approved": [1, 10, 50, 100, 500],
    "questions-answered": [1, 10, 50, 100, 500, 1000],
    "ensembles-run": [1, 5, 10, 25, 50],
    "repositories-shipped": [1, 3, 5, 10, 25],
  });
  assert.equal(unlockKey("prs-shipped", 250), "prs-shipped:250");
  assert.deepEqual(parseTierKey("prs-shipped:250"), { ladderId: "prs-shipped", threshold: 250 });
  assert.equal(parseTierKey("line-by-line"), null);
  assert.deepEqual(tierKeysReached("repositories-shipped", 4), ["repositories-shipped:1", "repositories-shipped:3"]);
});

test("levels and their gates are exactly the plan's, and no gate is availability-gated", () => {
  assert.deepEqual(LEVELS.map(({ level, name, yegge, gates }) => ({ level, name, yegge, gates })), [
    { level: 0, name: "Newcomer", yegge: null, gates: [] },
    { level: 1, name: "Solo", yegge: 5, gates: ["first-ship"] },
    { level: 2, name: "Squad", yegge: 6, gates: ["three-at-once", "prs-shipped:50", "on-the-calendar"] },
    { level: 3, name: "Fleet", yegge: 7, gates: ["ten-at-once", "prs-shipped:250", "standing-orders"] },
    { level: 4, name: "Orchestrator", yegge: 8, gates: ["command-deck", "your-own-resident", "workflow-author"] },
  ]);
  for (const gate of LEVELS.flatMap((level) => level.gates)) {
    assert.ok(ALL_UNLOCK_KEYS.includes(gate), `${gate} is a catalogue key`);
    const def = ACHIEVEMENTS.find((candidate) => candidate.id === gate);
    assert.equal(def?.availability, undefined, `${gate} gates a level, so it is never hidden`);
  }
  assert.deepEqual(
    Object.fromEntries(ACHIEVEMENTS.filter((def) => def.gatesLevel !== undefined).map((def) => [def.id, def.gatesLevel])),
    {
      "first-ship": 1, "three-at-once": 2, "on-the-calendar": 2, "ten-at-once": 3, "standing-orders": 3,
      "command-deck": 4, "your-own-resident": 4, "workflow-author": 4,
    },
  );
  assert.deepEqual(LADDERS.find((ladder) => ladder.id === "prs-shipped")?.gateTiers, { 50: 2, 250: 3 });
});

test("computeLevel climbs only while every gate of each lower level is unlocked", () => {
  assert.equal(computeLevel([]), 0);
  assert.equal(computeLevel(["first-ship"]), 1);
  // Level 2's gates without level 1's earn nothing: levels are earned in order.
  assert.equal(computeLevel(["three-at-once", "prs-shipped:50", "on-the-calendar"]), 0);
  assert.equal(computeLevel(["first-ship", "three-at-once", "prs-shipped:50"]), 1);
  assert.equal(computeLevel(["first-ship", "three-at-once", "prs-shipped:50", "on-the-calendar"]), 2);
  const fleet = ["first-ship", "three-at-once", "prs-shipped:50", "on-the-calendar", "ten-at-once", "prs-shipped:250", "standing-orders"];
  assert.equal(computeLevel(fleet), 3);
  // Level 4 without level 3 stays at 2.
  assert.equal(computeLevel([...fleet.slice(0, 4), "command-deck", "your-own-resident", "workflow-author"]), 2);
  assert.equal(computeLevel(new Set([...fleet, "command-deck", "your-own-resident", "workflow-author"])), 4);
});

test("First pipeline is shown only while the pipeline integration is offered; everything else always", () => {
  const flags = FEATURE_FLAGS_DEFAULTS;
  const pipeline = ACHIEVEMENTS.find((def) => def.id === "first-pipeline")!;
  assert.equal(achievementAvailable(pipeline, { flags, pipelineIntegration: false }), false);
  assert.equal(achievementAvailable(pipeline, { flags, pipelineIntegration: true }), true);
  const gated = ACHIEVEMENTS.filter((def) => !achievementAvailable(def, { flags, pipelineIntegration: false }));
  assert.deepEqual(gated.map((def) => def.id), ["first-pipeline"]);
});

test("Voice achievements are always shown, untagged, with a how-to that says to turn Voice on", () => {
  for (const id of ["call-sign", "speak-up"]) {
    const def = ACHIEVEMENTS.find((candidate) => candidate.id === id)!;
    assert.equal(def.availability, undefined);
    assert.match(def.howWithoutVoice ?? "", /Turn on Voice addressing/);
  }
});

test("the hands-on set is exactly the operator's own actions, and Bring your own work is not one", () => {
  assert.deepEqual(ACHIEVEMENTS.filter((def) => def.handsOn).map((def) => def.id).sort(), [
    "answered", "archivist", "away-and-back", "call-sign", "equipped", "lesson-learned", "line-by-line", "on-the-calendar",
    "read-the-report", "reviewer", "second-opinion", "speak-up", "unstuck", "workflow-author", "your-own-resident",
  ]);
});

test("every one-off says how to unlock it and what happened, in project prose", () => {
  for (const def of ACHIEVEMENTS) {
    assert.ok(def.name && def.how && def.did, def.id);
    for (const text of [def.name, def.how, def.did, def.howWithoutVoice ?? ""]) assert.doesNotMatch(text, /—/, `${def.id} has an em dash`);
  }
  const live = ACHIEVEMENTS.filter((def) => def.start === "live").map((def) => def.id).sort();
  assert.deepEqual(live, [
    "away-and-back", "back-to-green", "call-sign", "clean-bill", "command-deck", "equipped", "green-first-time", "lesson-learned",
    "line-by-line", "not-a-nit", "second-opinion", "shelved-for-later", "ten-at-once", "three-at-once", "tour-guide", "unstuck",
  ]);
});

test("the Achievements flag is an ordinary read-write preview", () => {
  const flag = FEATURE_FLAGS.find((candidate) => candidate.id === ACHIEVEMENTS_FLAG_ID);
  assert.equal(flag?.stage, "preview");
  assert.equal(flag?.label, "Achievements");
  assert.equal(flag?.sessionSetting, "read-write");
  assert.equal("optIn" in flag!, false);
});

test("isAchievementOperator accepts only the actors that name the operator acting by hand", () => {
  for (const actor of ["human", "mctl", "home-approval:session-1"]) assert.equal(isAchievementOperator(actor), true, actor);
  for (const actor of ["foreman", "standing-approval", "session:other", "home:session-1", null, undefined, ""]) {
    assert.equal(isAchievementOperator(actor), false, String(actor));
  }
});
