import assert from "node:assert/strict";
import test from "node:test";
import { spansText } from "../src/mod/pane/roles.ts";
import type { HomeDispatchStage } from "../src/shared/home-dispatch.ts";
import { backlogCard, cardColumns, needsYouCard, residentCard, roundsLine, sessionCard, stageBar, type InboxCard } from "../src/modv2/hooks/inbox-card.ts";
import { item, resident, run } from "./helpers/modv2-inbox-fixtures.ts";

/** A card as a person reads it: the heading, then each line. */
const read = (card: InboxCard): string[] => [spansText(card.heading), ...card.lines.map((line) => spansText(line))];

const STAGES: HomeDispatchStage[] = [
  { name: "Checks", tone: "passed" },
  { name: "Review", tone: "running" },
  { name: "Ship", tone: "waiting" },
];

test("A backlog card says whether autopilot will start it, with its place in the queue", () => {
  const on = backlogCard(item({ taskId: "next", title: "headless-banner", state: "queued", queuePosition: 2, model: "Opus 4.8", runtime: null }), 60);
  assert.deepEqual(read(on), ["◌ headless-banner", "ship · Opus 4.8", "autopilot on · #2"]);
  assert.equal(on.key, "backlog:next");
  assert.equal(on.lines[1]?.[0]?.role, "ready");

  const off = backlogCard(item({ taskId: "parked", title: "parked-idea", state: "shelved", queuePosition: 3, runtime: null, repoName: "other", inThisRepo: false }), 60);
  assert.deepEqual(read(off), ["◌ parked-idea", "ship · Claude Code · other", "autopilot off"], "a parked task has no place in the queue");
  assert.equal(off.lines[1]?.[0]?.role, "meta");
});

test("A session card reads name, then type · model · elapsed, then its stages, then its repair rounds", () => {
  const card = sessionCard(
    item({ taskId: "fix", title: "fix-auth-bug", model: "Opus 4.8", elapsedMs: 12 * 60_000, run: run({ slug: "general-review", step: 2, of: 3, stages: STAGES, stageIndex: 1 }) }),
    60,
  );
  const [heading, facts, workflow, rounds] = read(card);
  assert.equal(heading, "● fix-auth-bug");
  assert.equal(facts, "ship · Opus 4.8 · 12m");
  assert.ok(workflow?.startsWith("general-review  █"), workflow);
  assert.ok(workflow?.endsWith("  Review 2/3"), workflow);
  assert.equal(rounds, "rounds ●●○ R2/3");
  assert.equal(card.key, "session:fix");
  assert.equal(card.attention, false);
});

test("Every card line fits inside the card's border at the pane's width", () => {
  for (const columns of [30, 48, 80]) {
    const card = sessionCard(
      item({ taskId: "t", title: "a".repeat(200), model: "Sonnet 5", elapsedMs: 90 * 60_000, run: run({ slug: "a-very-long-workflow-name", stages: [...STAGES, ...STAGES], stageIndex: 3, step: 1, of: 2 }) }),
      columns,
    );
    for (const line of read(card)) assert.ok(line.length <= cardColumns(columns), `${columns}: "${line}" is ${line.length} wide`);
  }
});

test("A card falls back to the agent when no model is known, and names another repository", () => {
  const [, facts] = read(sessionCard(item({ taskId: "t", agent: "codex", inThisRepo: false, repoName: "api" }), 60));
  assert.equal(facts, "ship · Codex · api");
});

test("The stage bar draws one segment per stage, stretched to fill, in the tone's glyph", () => {
  const bar = stageBar(STAGES, 1, 40);
  const segments = bar.filter((part) => /[█▓░▒╳]/.test(part.text));
  assert.deepEqual(segments.map((part) => part.text[0]), ["█", "▓", "░"]);
  assert.deepEqual(segments.map((part) => part.role), ["ready", "running", "meta"]);
  assert.ok(new Set(segments.map((part) => part.text.length)).size === 1, "every stage is as wide as the others");
  assert.ok(spansText(bar).length <= 40);
});

test("A failed stage is marked in words as well as colour, and a settled run names its last stage", () => {
  const failed = stageBar([{ name: "Checks", tone: "passed" }, { name: "Review", tone: "failed" }], 1, 40);
  assert.ok(spansText(failed).endsWith("Review ✗ 2/2"));
  assert.ok(failed.some((part) => part.text.startsWith("╳") && part.role === "blocked"));
  assert.ok(spansText(stageBar(STAGES.map((stage) => ({ ...stage, tone: "passed" as const })), null, 40)).endsWith("Ship 3/3"));
});

test("Too narrow for both, the bar keeps a column a stage and the caption gives way", () => {
  const bar = stageBar(STAGES, 1, 9);
  assert.ok(spansText(bar).length <= 9, spansText(bar));
  assert.ok(spansText(bar).startsWith("█ ▓ ░"));
});

test("Repair rounds fill one dot per round spent, and say so when none are left", () => {
  assert.equal(roundsLine({ step: null, of: null }), null, "a run that allows no repairs has no rounds line");
  assert.equal(spansText(roundsLine({ step: null, of: 3 })!), "rounds ○○○ R0/3");
  assert.equal(spansText(roundsLine({ step: 3, of: 3 })!), "rounds ●●● R3/3 · no repairs left");
});

test("Without a stage list a card names its workflow and where it is, and a blocked run reads as blocked", () => {
  const card = sessionCard(item({ taskId: "t", run: run({ slug: "ship", status: "blocked", phase: null, blockedReason: "round_limit" }) }), 60);
  const workflow = card.lines[1]!;
  assert.equal(spansText(workflow), "ship · round_limit");
  assert.equal(workflow[0]?.role, "blocked");
});

test("A Needs you card says how long it has waited, on what, and quotes the question", () => {
  const card = needsYouCard(
    item({ taskId: "ask", title: "auth-docs", state: "waiting", changedAt: 1_000, pending: { reviewId: "r", kind: "question", question: "Delete the shim?", allowsText: true, dashboardOnly: false } }),
    60,
    1_000 + 7 * 60_000,
  );
  assert.deepEqual(read(card), ["▲ auth-docs", "waited 7m · question", "Delete the shim?"]);
  assert.equal(card.key, "needs:ask");
  assert.equal(card.attention, true, "drawn in the warning colour");
});

test("A resident card reads loop state · model · context, then when it next wakes", () => {
  const card = residentCard(resident({ runId: "r1", name: "Librarian", loopState: "waiting", model: "Haiku 4.5", contextPercent: 41.6, nextWakeAt: 10 * 60_000 }), 60, 0);
  assert.deepEqual(read(card), ["◌ Librarian", "waiting · Haiku 4.5 · ctx 42%", "wakes in 10m"]);
  assert.equal(card.key, "resident:r1");
  assert.deepEqual(card.follow, { taskId: "task-r1", title: "Librarian" });
  assert.deepEqual(read(residentCard(resident({ runId: "r2", loopState: "paused", pauseReason: "budget" }), 60, 0)).at(-1), "paused · budget");
});
