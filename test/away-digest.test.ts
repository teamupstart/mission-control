import { test } from "node:test";
import assert from "node:assert/strict";
import { workflowInboxRows } from "../src/shared/inbox/fold.ts";
import { mkSession } from "./helpers/session-fixture.ts";
import { LADDER_SUMMARY } from "./helpers/workflow-ladder.ts";
import { buildDigest } from "../src/server/away/digest.ts";
import { closeBuffer, emptyBuffer, foldAlerts, mergeBuffers } from "../src/shared/away-buffer.ts";
import { detectAlerts, type Alert } from "../src/shared/alerts.ts";

// The digest's two tiers. Only the deterministic one is exercised here
// (`narrative: false`): the model tier spawns a real `claude -p`, which a unit test
// must never do. What matters at this level is that the cheap tier is always
// complete on its own, because it is what the model tier falls back to.

function mkAlert(over: Partial<Alert> = {}): Alert {
  return {
    id: "idle:a",
    kind: "idle",
    title: "auth went idle",
    body: "idle",
    sessionId: "a",
    severity: "info",
    ...over,
  };
}

const NO_MODEL = { narrative: false as const };

test("a quiet away window produces an EMPTY digest - returning to '0 finished' says nothing", async () => {
  const d = await buildDigest(emptyBuffer(0), 1000, NO_MODEL);
  assert.equal(d.empty, true);
  assert.equal(d.rollup, "");
  assert.deepEqual(d.lines, []);
});

test("the deterministic tier is complete on its own", async () => {
  const buf = foldAlerts(
    emptyBuffer(0),
    [
      mkAlert({ id: "idle:a", title: "auth went idle" }),
      mkAlert({ id: "idle:b", title: "docs went idle" }),
      mkAlert({ id: "stuck:c:silent-working", kind: "stuck", title: "api looks stuck", body: "silent for 12m" }),
    ],
    500,
  );
  const d = await buildDigest(buf, 1000, NO_MODEL);
  assert.equal(d.empty, false);
  assert.equal(d.rollup, "1 stuck · 2 finished");
  assert.equal(d.lines.length, 3);
  // Stuck leads, so the digest can't bury the thing that needs you.
  assert.match(d.lines[0]!, /api looks stuck/);
  assert.equal(d.narrative, null);
});

test("the digest carries the window it covers", async () => {
  const buf = foldAlerts(emptyBuffer(42), [mkAlert()], 100);
  const d = await buildDigest(buf, 9000, NO_MODEL);
  assert.equal(d.since, 42);
  assert.equal(d.until, 9000);
});

test("a merged digest reports the time you were AWAY, not the span it covers", async () => {
  // Away 10:00-10:10, back at the desk for the next fifty minutes, away again
  // 11:00-11:10. The card must say 20 minutes, not 70.
  const MIN = 60_000;
  const first = closeBuffer(foldAlerts(emptyBuffer(0), [mkAlert({ id: "idle:a" })], MIN), 10 * MIN);
  const second = closeBuffer(
    foldAlerts(emptyBuffer(60 * MIN), [mkAlert({ id: "idle:b" })], 61 * MIN),
    70 * MIN,
  );
  const d = await buildDigest(mergeBuffers(first, second), 70 * MIN, NO_MODEL);
  assert.equal(d.awayMs, 20 * MIN);
  assert.equal(d.since, 0); // the events still date from the first window
});

test("a single window's away time is what it covered, not how late the digest was read", async () => {
  // The digest is read after you are back - sometimes much later, if no dashboard was
  // open to claim it - and the walk back to your chair is not time you were away.
  const buf = closeBuffer(foldAlerts(emptyBuffer(0), [mkAlert()], 100), 600_000);
  const d = await buildDigest(buf, 3_600_000, NO_MODEL);
  assert.equal(d.awayMs, 600_000);
});

test("an open window is still measured to now, so it has an honest span before closing", async () => {
  const buf = foldAlerts(emptyBuffer(0), [mkAlert()], 100);
  const d = await buildDigest(buf, 300_000, NO_MODEL);
  assert.equal(d.awayMs, 300_000);
});

test("an empty buffer never reaches the model at all", async () => {
  // buildDigest returns before narrate() when there is nothing to summarise, so a
  // quiet away window costs zero tokens. Asserted by leaving the model ENABLED and
  // requiring the call to return promptly with narrative null.
  const started = Date.now();
  const d = await buildDigest(emptyBuffer(0), 1000);
  assert.equal(d.empty, true);
  assert.equal(d.narrative, null);
  assert.ok(Date.now() - started < 2000, "should not have spawned a model call");
});

// ---- achievements (Phase 5) ----

const ACHIEVEMENT_LINES = {
  lines: [
    { title: "Level 1 reached: Solo.", text: "You earned First ship.", level: true },
    { title: "First ship.", text: "A pull request from a ship task merged.", key: "first-ship", level: false },
  ],
  rollup: "1 achievement · 1 level",
  batchIds: ["b1"],
};

test("achievement lines ride beside the event lines, and the rollup gains their count", async () => {
  const buf = foldAlerts(emptyBuffer(0), [mkAlert()], 100);
  const d = await buildDigest(buf, 1000, { ...NO_MODEL, achievements: ACHIEVEMENT_LINES });
  assert.equal(d.rollup, "1 finished · 1 achievement · 1 level");
  assert.deepEqual(d.lines, ["auth went idle - idle"]);
  assert.deepEqual(d.achievements, ACHIEVEMENT_LINES.lines);
  assert.equal(d.achievements![0]!.level, true, "a level leads");
  assert.deepEqual(d.achievementBatchIds, ["b1"]);
});

test("a digest of achievement lines alone is not empty, and never asks the model", async () => {
  const d = await buildDigest(emptyBuffer(1000), 1000, { achievements: ACHIEVEMENT_LINES });
  assert.equal(d.empty, false);
  assert.equal(d.rollup, "1 achievement · 1 level");
  assert.deepEqual(d.lines, []);
  assert.equal(d.narrative, null);
  assert.equal(d.awayMs, 0, "no window to measure");
});

test("the buffer's own achievement events never become string lines; the store's lines are the record", async () => {
  const buf = foldAlerts(emptyBuffer(0), [
    mkAlert(),
    { id: "achievement:first-ship", kind: "achievement", title: "Achievement unlocked: First ship", body: "", sessionId: null, severity: "info" },
  ], 100);
  const d = await buildDigest(buf, 1000, NO_MODEL);
  assert.deepEqual(d.lines, ["auth went idle - idle"]);
  assert.equal(d.rollup, "1 finished");
  assert.equal(d.achievements, undefined);
  const onlyAchievements = foldAlerts(emptyBuffer(0), [
    { id: "achievement:first-ship", kind: "achievement", title: "Achievement unlocked: First ship", body: "", sessionId: null, severity: "info" },
  ], 100);
  assert.equal((await buildDigest(onlyAchievements, 1000, NO_MODEL)).empty, true, "without store lines there is nothing to say");
});

test("open workflow cards appear once even in quiet windows and replace buffered waits", async () => {
  const run = { ...LADDER_SUMMARY, workflowName: "Review",
    attention: { need: "owed" as const, since: 1, stopKey: "key", cause: "waiting for resubmission" } };
  const session = mkSession({ id: "session", name: "June" });
  const sessions = new Map([[session.id, session]]);
  const { workflowRows: workflowCards } = workflowInboxRows({ workflowRuns: [run, run] }, sessions);
  const hidden = workflowInboxRows({ workflowRuns: [run], categories: { workflowRuns: false } }, sessions);
  assert.equal(hidden.workflowRows.length, 0);
  const quiet = emptyBuffer(0);
  const waiting = foldAlerts(quiet, [mkAlert({ kind: "workflow-attention", id: "workflow-attention:key",
    title: "Review needs your action", body: "waiting for resubmission" })], 12);
  for (const buf of [quiet, waiting]) {
    const digest = await buildDigest(buf, 20, { ...NO_MODEL, workflowCards });
    assert.equal(digest.empty, false);
    assert.deepEqual(digest.lines, ["Review (June): waiting for resubmission"]);
    assert.equal(digest.rollup, "1 open workflow card");
  }
  // A hidden category or disabled preview no longer supplies a card, but the event still happened.
  const history = await buildDigest(waiting, 20, { ...NO_MODEL, workflowCards: hidden.workflowRows });
  assert.equal(history.empty, false);
  assert.deepEqual(history.lines, ["Review needs your action - waiting for resubmission"]);
  const newer = foldAlerts(waiting, [mkAlert({ kind: "workflow-attention", id: "workflow-attention:other",
    title: "Another run stalled", body: "waiting for progress" })], 15);
  assert.deepEqual((await buildDigest(newer, 20, { ...NO_MODEL, workflowCards })).lines,
    ["Review (June): waiting for resubmission", "Another run stalled - waiting for progress"]);
  assert.equal(waiting.events.length, 1);
});

test("the open Inspector card replaces its enablement alert but keeps unrelated history", async () => {
  const run = { ...LADDER_SUMMARY, status: "blocked" as const, phase: "inspector_disabled",
    attention: { need: "hard" as const, stopKey: "inspector", since: 1, cause: "Inspector disabled" } };
  const session = mkSession({ id: "session", name: "June" });
  const { workflowRows: workflowCards } = workflowInboxRows({ workflowRuns: [run] }, new Map([[session.id, session]]));
  const scope = { sessions: [session], tasks: [], stalls: [] };
  const alerts = detectAlerts({ ...scope, workflowRuns: [LADDER_SUMMARY] }, { ...scope, workflowRuns: [run] });
  assert.equal(alerts[0]?.id, "workflow:run:inspector-enablement");
  const buf = foldAlerts(emptyBuffer(0), [...alerts, mkAlert()], 12);
  const digest = await buildDigest(buf, 20, { ...NO_MODEL, workflowCards });
  assert.deepEqual(digest.lines, [`${run.workflowName} (June): Inspector disabled`, "auth went idle - idle"]);
});
