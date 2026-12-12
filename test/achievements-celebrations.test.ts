import assert from "node:assert/strict";
import test from "node:test";
import { LEVELS, type AchievementBatchView, type AchievementsView } from "../src/shared/achievements.ts";
import type { AwayDigest } from "../src/shared/away-buffer.ts";
import type { VoiceState } from "../src/shared/voice.ts";
import {
  achievementDigestLines,
  backfillBreakdown,
  backfillHeadline,
  countsFromTodayLine,
  gatingProgress,
  levelEarned,
  levelEyebrow,
  levelSentence,
  listJoin,
  ribbonEyebrow,
  unlockDid,
  unlockName,
} from "../src/shared/achievement-celebrations.ts";
import {
  ACK_RETRY_DELAYS_MS,
  acknowledgeCelebratedBatch,
  celebrationChime,
  celebrationHold,
  createCelebrationQueue,
  mergeCelebration,
  type CelebrationHoldInput,
} from "../src/web/achievements/celebrations.ts";
import { createDigestClaims, digestReceiptIds, nextDigest, readDigest, shouldReadWaitingDigest } from "../src/web/lib/awayMode.ts";
import type { AwayConfig } from "../src/shared/protocol.ts";

// Phase 5's celebrations, without a DOM: the words a celebration says, the digest's achievement
// lines, the queue's merge order, its holds and chime, and the dashboard's digest receipt rules.

let nextId = 0;
function batch(over: Partial<AchievementBatchView> & Pick<AchievementBatchView, "keys">): AchievementBatchView {
  nextId += 1;
  return { id: `b${nextId}`, kind: "live", createdAt: nextId, levelBefore: 0, levelReached: null, ...over };
}

function view(batches: AchievementBatchView[], over: Partial<AchievementsView> = {}): AchievementsView {
  return {
    enabled: true, level: 0, unlocks: [], ladders: {}, batches, firstEnabledAt: 1, tourActive: false, awayDigestWaiting: false,
    ...over,
  };
}

// ---- copy ----

test("a tier's name and sentence read as the ladder's", () => {
  assert.equal(unlockName("prs-shipped:50"), "PRs shipped · 50");
  assert.equal(unlockDid("prs-shipped:50"), "Your 50th pull request merged.");
  assert.equal(unlockDid("prs-shipped:1"), "Your first pull request merged.");
  assert.equal(unlockDid("tasks-completed:1"), "Your first task reached done.");
  assert.equal(unlockDid("prs-shipped:1000"), "Your 1,000th pull request merged.");
  assert.equal(unlockName("line-by-line"), "Line by line");
  assert.equal(unlockDid("line-by-line"), "You sent a line comment from the files viewer.");
});

test("the ribbon's eyebrow names the group, or the level a tier gates", () => {
  assert.equal(ribbonEyebrow("line-by-line"), "Achievement unlocked · Discovery");
  assert.equal(ribbonEyebrow("first-chat"), "Achievement unlocked · First time");
  assert.equal(ribbonEyebrow("tasks-completed:1"), "Ladder tier");
  assert.equal(ribbonEyebrow("prs-shipped:250"), "Ladder tier · gates level 3");
});

test("gating-tier copy is a template over LEVELS", () => {
  assert.equal(
    gatingProgress("prs-shipped:250", new Set(["prs-shipped:250"]), 2),
    "That's 1 of 3 for Fleet; Ten at once and Standing orders are still needed.",
  );
  assert.equal(
    gatingProgress("ten-at-once", new Set(["ten-at-once", "prs-shipped:250"]), 2),
    "That's 2 of 3 for Fleet; Standing orders is still needed.",
  );
  assert.equal(gatingProgress("line-by-line", new Set(), 0), null, "gates nothing");
  assert.equal(gatingProgress("first-ship", new Set(["first-ship"]), 1), null, "a level already reached");
  assert.equal(
    gatingProgress("standing-orders", new Set(["ten-at-once", "prs-shipped:250", "standing-orders"]), 1),
    "That's all 3 for Fleet; Squad comes first.",
  );
});

test("the summaries: the backfill headline, its breakdown and what counts from today", () => {
  assert.equal(backfillHeadline(21, 1), "You've already earned 21 achievements and reached level 1, Solo.");
  assert.equal(backfillHeadline(1, 0), "You've already earned 1 achievement.");
  assert.equal(
    backfillBreakdown(["first-ship", "first-chat", "on-the-calendar", "prs-shipped:1", "prs-shipped:10", "right-first-time"]),
    "From your history: 2 first-time, 1 discovery, 2 ladder tiers and 1 craft.",
  );
  const today = countsFromTodayLine();
  assert.match(today, /^Three at once, Ten at once, Command deck and \d+ more count only from today/);
  assert.doesNotMatch(today, /cap/i, "the summary never explains the level cap");
  assert.equal(levelSentence(3), "You earned Ten at once, PRs shipped · 250 and Standing orders: 10 or more agents, managed by hand.");
  // Named from the catalogue's gates, so a changed gate or threshold changes the sentence with it.
  for (const def of LEVELS.slice(1)) {
    assert.equal(levelEarned(def.level), `You earned ${listJoin(def.gates.map(unlockName))}`);
    assert.ok(levelSentence(def.level).startsWith(`${levelEarned(def.level)}: `));
  }
  assert.equal(levelEarned(0), "", "Newcomer has no gates");
});

test("digest lines: a level leads, each live unlock is a line, and the rollup counts both", () => {
  const { lines, rollup } = achievementDigestLines([
    batch({ keys: ["ten-at-once", "prs-shipped:250", "standing-orders"], levelBefore: 2, levelReached: 3 }),
  ]);
  assert.equal(rollup, "3 achievements · 1 level");
  assert.deepEqual(lines[0], { title: "Level 3 reached: Fleet.", text: "You earned Ten at once, PRs shipped · 250 and Standing orders.", level: true });
  assert.deepEqual(lines.slice(1).map((line) => [line.title, line.key, line.level]), [
    ["Ten at once.", "ten-at-once", false],
    ["PRs shipped · 250.", "prs-shipped:250", false],
    ["Standing orders.", "standing-orders", false],
  ]);
});

test("digest lines: a backfill leads with its summary, which names its level, then the line about today; a back-on its count", () => {
  const backfill = achievementDigestLines([batch({ kind: "backfill", keys: ["first-ship", "prs-shipped:1"], levelReached: 1 })]);
  assert.deepEqual(backfill.lines.map((line) => line.title), [
    "You've already earned 2 achievements and reached level 1, Solo.",
    "",
  ]);
  assert.equal(backfill.lines[0]!.key, undefined, "a summary line names no unlock");
  assert.match(backfill.lines[1]!.text, /count only from today/);
  assert.equal(backfill.rollup, "2 achievements · 1 level");
  const backOn = achievementDigestLines([batch({ kind: "back-on", keys: ["first-chat", "tasks-completed:1"] })]);
  assert.deepEqual(backOn.lines, [{ title: "2 earned while achievements were off.", text: "First chat and Tasks completed · 1", level: false }]);
  assert.equal(backOn.rollup, "2 achievements");
});

// ---- the queue ----

test("merge order: a level leads, then a tier, then a one-off", () => {
  const ribbon = mergeCelebration([batch({ keys: ["first-chat", "tasks-completed:1"] })])!;
  assert.equal(ribbon.kind, "ribbon");
  assert.deepEqual(ribbon.keys, ["tasks-completed:1", "first-chat"], "a tier beats a one-off");
  const gating = mergeCelebration([batch({ keys: ["tasks-completed:10", "prs-shipped:250", "line-by-line"] })])!;
  assert.equal(gating.lead, "prs-shipped:250", "a tier a level needs beats one it does not");
  const higher = mergeCelebration([batch({ keys: ["prs-shipped:1", "prs-shipped:10"] })])!;
  assert.equal(higher.lead, "prs-shipped:10", "the higher tier of a ladder");
  const level = mergeCelebration([
    batch({ keys: ["line-by-line"] }),
    batch({ keys: ["on-the-calendar"], levelBefore: 1, levelReached: 2 }),
  ])!;
  assert.equal(level.kind, "level-up");
  assert.equal(level.levelReached, 2);
  assert.equal(level.batchIds.length, 2, "both batches are one celebration");
});

test("a summary batch absorbs the live batches pending with it", () => {
  const live = batch({ keys: ["first-chat"], levelReached: 1 });
  const backfill = batch({ kind: "backfill", keys: ["first-ship", "prs-shipped:1"] });
  const merged = mergeCelebration([live, backfill])!;
  assert.equal(merged.kind, "summary");
  assert.deepEqual(merged.summary, { kind: "backfill", keys: ["first-ship", "prs-shipped:1"] });
  assert.deepEqual(merged.liveKeys, ["first-chat"]);
  assert.deepEqual(merged.batchIds, [live.id, backfill.id]);
  assert.equal(merged.levelReached, 1);
  assert.equal(mergeCelebration([batch({ kind: "back-on", keys: ["first-chat"] })])!.summary!.kind, "back-on");
  assert.equal(mergeCelebration([]), null);
});

test("Maestro, beyond Yegge's levels, reads as Beyond Yegge 8, never as a Yegge number", () => {
  assert.equal(levelEyebrow(4), "Level 4 · Yegge level 8");
  assert.equal(levelEyebrow(5), "Level 5 · Beyond Yegge 8");
  assert.equal(levelEyebrow(0), "Level 0", "nobody reaches level 0, so it names no Yegge level");
  assert.equal(
    levelSentence(5),
    "You earned Ensembles run · 5, All stations, Spoken messages · 500 and Cross-repository ship: conducting ensembles and residents by voice, across repositories.",
  );
  assert.equal(backfillHeadline(7, 5), "You've already earned 7 achievements and reached level 5, Maestro.");
  // Its voice gate tells a level 4 user what is left when one of the others arrives.
  assert.equal(
    gatingProgress("cross-repository-ship", new Set(["ensembles-run:5"]), 4),
    "That's 2 of 4 for Maestro; All stations and Spoken messages · 500 are still needed.",
  );
});

test("a level 4 user whose history meets every Maestro gate sees one summary that names level 5", () => {
  // The new sources backfill into their own batch; the older sources' live catch-up follows it.
  const backfill = batch({ kind: "backfill", keys: ["all-stations", "cross-repository-ship", "spoken-messages:500"], levelBefore: 4, levelReached: 5 });
  const live = batch({ keys: ["first-resident"], levelBefore: 5 });
  const merged = mergeCelebration([backfill, live])!;
  assert.equal(merged.kind, "summary");
  assert.equal(merged.levelBefore, 4);
  assert.equal(merged.levelReached, 5);
  assert.deepEqual(merged.summary, { kind: "backfill", keys: ["all-stations", "cross-repository-ship", "spoken-messages:500"] });
  assert.equal(backfillHeadline(merged.summary!.keys.length, merged.levelReached!), "You've already earned 3 achievements and reached level 5, Maestro.");
  // Live alone, the same rise is the level-up dialog.
  const levelUp = mergeCelebration([batch({ keys: ["cross-repository-ship"], levelBefore: 4, levelReached: 5 })])!;
  assert.equal(levelUp.kind, "level-up");
  assert.equal(levelUp.levelReached, 5);
});

const SPEAKING = { mode: "listening", speech: { job: { id: "j", purpose: "reply", state: "speaking", cardId: null } } } as unknown as VoiceState;
const PUSH_TO_TALK = { mode: "push-to-talk", pushToTalkSession: "s", speech: { job: null } } as unknown as VoiceState;
const CLEAR_VOICE = { mode: "listening", pushToTalkSession: "s", speech: { job: { id: "j", purpose: "reply", state: "finished", cardId: null } } } as unknown as VoiceState;

test("holds: speaking, push-to-talk held, away, a tour, the off switch, and the digest card", () => {
  const clear: CelebrationHoldInput = { voice: CLEAR_VOICE, away: false, tourActive: false, enabled: true, digestShowing: false };
  assert.equal(celebrationHold(clear), null, "push-to-talk configured is not push-to-talk held");
  assert.equal(celebrationHold({ ...clear, voice: null }), null);
  assert.equal(celebrationHold({ ...clear, voice: SPEAKING }), "speaking");
  assert.equal(celebrationHold({ ...clear, voice: PUSH_TO_TALK }), "push-to-talk");
  assert.equal(celebrationHold({ ...clear, away: true }), "away");
  assert.equal(celebrationHold({ ...clear, away: null }), "away", "unknown until Away's first read");
  assert.equal(celebrationHold({ ...clear, tourActive: true }), "tour");
  assert.equal(celebrationHold({ ...clear, enabled: false }), "off");
  assert.equal(celebrationHold({ ...clear, digestShowing: true }), "digest");
});

test("the chime: the longer one for a level, none with the setting off", () => {
  const ribbon = mergeCelebration([batch({ keys: ["first-chat"] })])!;
  const level = mergeCelebration([batch({ keys: ["first-ship"], levelReached: 1 })])!;
  const summary = mergeCelebration([batch({ kind: "backfill", keys: ["first-ship"], levelReached: 1 })])!;
  assert.equal(celebrationChime(ribbon, true), "achievement");
  assert.equal(celebrationChime(level, true), "achievement-level");
  assert.equal(celebrationChime(summary, true), "achievement");
  assert.equal(celebrationChime(level, false), null);
});

test("the queue: one acknowledgement per merged batch, one chime, and nothing shown twice", () => {
  const acks: string[] = [];
  const chimes: string[] = [];
  const queue = createCelebrationQueue({ acknowledge: (id) => acks.push(id), chime: (kind) => chimes.push(kind) });
  const a = batch({ keys: ["first-chat"] });
  const b = batch({ keys: ["tasks-completed:1"] });
  assert.equal(queue.next(view([a, b]), "speaking", true), null, "held");
  assert.deepEqual(acks, []);
  const shown = queue.next(view([a, b]), null, true)!;
  assert.equal(shown.lead, "tasks-completed:1");
  assert.deepEqual(acks, [a.id, b.id]);
  assert.deepEqual(chimes, ["achievement"]);
  const c = batch({ keys: ["line-by-line"] });
  assert.equal(queue.next(view([a, b, c]), null, true), null, "one celebration at a time");
  queue.dismiss();
  // The acknowledgement's event has not arrived yet: a and b are still in the view.
  const following = queue.next(view([a, b, c]), null, false)!;
  assert.deepEqual(following.keys, ["line-by-line"]);
  assert.deepEqual(acks, [a.id, b.id, c.id]);
  assert.deepEqual(chimes, ["achievement"], "the chime setting is off");
  queue.dismiss();
  assert.equal(queue.next(view([]), null, true), null);
  assert.equal(queue.next(null, null, true), null, "the flag is off");
});

// ---- the dashboard's digest reads and receipt ----

const AT_DESK = { away: false, awaySince: null } as AwayConfig;
const AWAY = { away: true, awaySince: 1 } as AwayConfig;

function digest(over: Partial<AwayDigest> = {}): AwayDigest {
  return { since: 0, until: 1, awayMs: 1, rollup: "", lines: [], narrative: null, empty: false, ...over };
}

test("a dashboard reads the digest whenever achievement lines are waiting, not only on a return it saw", () => {
  assert.equal(shouldReadWaitingDigest({ waiting: true, away: AT_DESK, showing: false, busy: false }), true);
  assert.equal(shouldReadWaitingDigest({ waiting: false, away: AT_DESK, showing: false, busy: false }), false);
  assert.equal(shouldReadWaitingDigest({ waiting: true, away: AWAY, showing: false, busy: false }), false, "still away");
  assert.equal(shouldReadWaitingDigest({ waiting: true, away: null, showing: false, busy: false }), false, "Away not read yet");
  assert.equal(shouldReadWaitingDigest({ waiting: true, away: AT_DESK, showing: true, busy: false }), false, "a card is up");
  assert.equal(shouldReadWaitingDigest({ waiting: true, away: AT_DESK, showing: false, busy: true }), false, "a read or receipt in flight");
});

test("the receipt names the batches of the lines shown, and a failed read shows nothing to receipt", async () => {
  const lines = [{ title: "First chat.", text: "A chat task was completed.", key: "first-chat", level: false }];
  assert.deepEqual(digestReceiptIds(digest({ achievements: lines, achievementBatchIds: ["b1", "b2"] })), ["b1", "b2"]);
  assert.deepEqual(digestReceiptIds(digest({ lines: ["Task done: x"] })), [], "no achievement lines");
  assert.deepEqual(digestReceiptIds(null), []);
  assert.equal(await readDigest(async () => { throw new Error("aborted"); }), null);
  assert.equal(await readDigest(async () => null), null, "204 or a failed response");
  assert.equal(await readDigest(async () => digest({ empty: true })), null);
  const read = digest({ achievements: lines, achievementBatchIds: ["b1"] });
  assert.equal(await readDigest(async () => read), read);
});

test("a second read racing the receipt keeps the card; anything else replaces it", () => {
  const lines = [{ title: "First chat.", text: "", key: "first-chat", level: false }];
  const showing = digest({ lines: ["Task done: x"], achievements: lines, achievementBatchIds: ["b1"] });
  const repeat = digest({ achievements: lines, achievementBatchIds: ["b1"] });
  assert.equal(nextDigest(showing, repeat), showing);
  const fresh = digest({ achievements: lines, achievementBatchIds: ["b2"] });
  assert.equal(nextDigest(showing, fresh), fresh);
  assert.equal(nextDigest(null, repeat), repeat);
});

test("the race guard keeps the card only when every batch the read names is already on it", () => {
  const lines = [{ title: "First chat.", text: "", key: "first-chat", level: false }];
  const showing = digest({ achievements: lines, achievementBatchIds: ["b1", "b2"] });
  // A subset of what is shown, in any order: the same lines, so the card stays.
  assert.equal(nextDigest(showing, digest({ achievements: lines, achievementBatchIds: ["b2", "b1"] })), showing);
  assert.equal(nextDigest(showing, digest({ achievements: lines, achievementBatchIds: ["b2"] })), showing);
  // One shown batch and one new: the read carries a line the card lacks, so it replaces it.
  const overlap = digest({ achievements: lines, achievementBatchIds: ["b1", "b3"] });
  assert.equal(nextDigest(showing, overlap), overlap, "a partial overlap is new news");
  // No batch ids at all: nothing ties it to the card, so it replaces it.
  const unnamed = digest({ achievements: lines, achievementBatchIds: [] });
  assert.equal(nextDigest(showing, unnamed), unnamed);
  const missing = digest({ lines: [] });
  assert.equal(nextDigest(showing, missing), missing, "no achievementBatchIds field");
  // A read that brings the window's own lines is a return's digest, whatever its ids.
  const withEvents = digest({ lines: ["Task done: y"], achievements: lines, achievementBatchIds: ["b1"] });
  assert.equal(nextDigest(showing, withEvents), withEvents);
  // A card showing with no ids of its own never swallows a read.
  const bare = digest({ lines: ["Task done: x"] });
  const read = digest({ achievements: lines, achievementBatchIds: ["b1"] });
  assert.equal(nextDigest(bare, read), read);
});

test("a celebration acknowledgement retries a network failure or a 5xx, and never a refusal", async (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const waits: number[] = [];
  const wait = async (ms: number) => { waits.push(ms); };
  const replies = (...outcomes: Array<number | Error>) => {
    const urls: string[] = [];
    const post = async (url: string) => {
      urls.push(url);
      const next = outcomes.shift()!;
      if (next instanceof Error) throw next;
      return new Response(null, { status: next });
    };
    return { post, urls };
  };

  const flaky = replies(new Error("offline"), 503, 200);
  assert.equal(await acknowledgeCelebratedBatch("b 1", flaky.post, wait), true);
  assert.deepEqual(flaky.urls, Array(3).fill("/api/achievements/batches/b%201/ack"));
  assert.deepEqual(waits, ACK_RETRY_DELAYS_MS.slice(0, 2));
  assert.equal(warn.mock.callCount(), 0);

  waits.length = 0;
  const refused = replies(404);
  assert.equal(await acknowledgeCelebratedBatch("b", refused.post, wait), false);
  assert.equal(refused.urls.length, 1, "a 4xx is final");
  assert.deepEqual(waits, []);
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /could not acknowledge celebration b \(HTTP 404\)/);

  const down = replies(...Array(ACK_RETRY_DELAYS_MS.length + 1).fill(500));
  assert.equal(await acknowledgeCelebratedBatch("b", down.post, wait), false);
  assert.equal(down.urls.length, ACK_RETRY_DELAYS_MS.length + 1, "it gives up after the last delay");
  assert.equal(warn.mock.callCount(), 2);
});

/** A promise the test settles by hand, and a flush for the `finally` chains behind it. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function scriptedClaims(canShow = true) {
  const reads: Array<ReturnType<typeof deferred<AwayDigest | null>>> = [];
  const receipts: Array<ReturnType<typeof deferred<void>>> = [];
  const shown: AwayDigest[] = [];
  const claims = createDigestClaims({
    read: () => { const d = deferred<AwayDigest | null>(); reads.push(d); return d.promise; },
    sendReceipt: () => { const d = deferred<void>(); receipts.push(d); return d.promise; },
    onRead: (d) => shown.push(d),
    canShow,
  });
  return { claims, reads, receipts, shown };
}

test("a receipt settling while a deferred read is out lets no third read start beside it", async () => {
  const { claims, reads, receipts, shown } = scriptedClaims();
  claims.claim(); // read A
  claims.claim(); // a return seen mid-read: deferred as B
  assert.equal(reads.length, 1);
  const a = digest({ achievementBatchIds: ["a"] });
  reads[0]!.resolve(a);
  await flush();
  assert.deepEqual(shown, [a]);
  assert.equal(reads.length, 2, "B starts once A settles");
  claims.receipt(["a"]); // A's card rendered
  receipts[0]!.resolve();
  await flush();
  assert.equal(claims.busy(), true, "B is still out after A's receipt settles");
  claims.claim(); // C arrives while B is out
  assert.equal(reads.length, 2, "C waits for B");
  reads[1]!.resolve(null);
  await flush();
  assert.equal(reads.length, 3, "C runs once B settles");
  reads[2]!.resolve(null);
  await flush();
  assert.equal(claims.busy(), false);
});

test("a return seen while the window cannot draw the card is kept, and claimed once it can", async () => {
  const { claims, reads, shown } = scriptedClaims(false);
  claims.claim();
  await flush();
  assert.equal(reads.length, 0, "the standalone voice card reads nothing");
  claims.setCanShow(true);
  assert.equal(reads.length, 1, "the kept return is claimed on the dashboard route");
  const d = digest();
  reads[0]!.resolve(d);
  await flush();
  assert.deepEqual(shown, [d]);
  claims.setCanShow(false);
  claims.setCanShow(true);
  assert.equal(reads.length, 1, "nothing kept, nothing claimed again");
});
