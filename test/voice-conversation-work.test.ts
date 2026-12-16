import assert from "node:assert/strict";
import test from "node:test";
import { mkSession } from "./helpers/session-fixture.ts";
import type { ReviewItem, Session } from "../src/shared/types.ts";
import { ConversationWork, type WorkCue } from "../src/server/voice/conversation-work.ts";
import { SpokenReplyInputSchema } from "../src/shared/voice-direct-answers.ts";
import { VoiceUtteranceSchema } from "../src/shared/voice-routing.ts";
import { ANNOUNCEMENT_FRESH_MS } from "../src/shared/voice-announcements.ts";
import { conversationRequest } from "./helpers/conversation-request.ts";
import { speakerStore } from "../src/server/voice/speakers.ts";
import type { AnnouncementJob, VoiceSpeechManager } from "../src/server/voice/speech.ts";

function cycle(generation: number, active: boolean) {
  return { generation, active, completedAt: generation ? 10 : null, updatedAt: 12, logicalKey: "native" };
}

function observe(t: test.TestContext, reviews: ReviewItem[] = []) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const session = mkSession({ id: "s", stateConfirmed: true, state: "idle", workCycle: cycle(1, false) });
  const cues: WorkCue[] = [];
  const work = new ConversationWork({
    session: () => session, pendingReviews: () => reviews, speak: cue => !!cues.push(cue), now: () => Date.now(), refresh() {},
  });
  work.attach("episode", session);
  t.after(() => work.detach());
  const change = (patch: Partial<Session>) => {
    Object.assign(session, patch);
    work.changed(session);
  };
  change({ state: "working", workCycle: cycle(1, true) });
  return { session, work, cues, change, tick: (ms: number) => t.mock.timers.tick(ms) };
}

const update = (milestone: string, words: string) => ({ event: "progress" as const, milestone, spoken: "<spoken>" + words + "</spoken>" });

test("one start through retries, concrete progress at 180 seconds across switches, immediate blockers and one completion", t => {
  const { work, session, cues, change, tick } = observe(t);
  const progress = (key: string, line: string) => work.progress(1, update(key, line), () => true);
  work.start(1);
  work.start(1);
  change({ activity: "Retrying", workCycle: { ...cycle(1, true), updatedAt: 14 } });
  assert.equal(progress("built", "The build passed."), true);
  tick(179_000);
  assert.equal(progress("tested", "The tests passed."), false);
  const blocker = { id: "block", kind: "other", reason: "private reason" } as Session["blocker"];
  change({ blocker });
  change({ blocker });
  assert.equal(cues.length, 3);
  assert.equal(cues[2]!.need, true);
  assert.equal(cues[2]!.valid(), true);
  change({ blocker: null });
  assert.equal(cues[2]!.valid(), false);
  work.detach("switch");
  work.attach("another", session);
  work.detach("switch");
  work.attach("episode", session);
  assert.equal(progress("tested", "The tests passed."), false);
  tick(1000);
  assert.equal(progress("built", "I built the dashboard."), false);
  assert.equal(progress("new", "The build passed!"), false);
  assert.equal(progress("new", "I’m still working."), false);
  assert.equal(progress("timer", "Three minutes have passed."), false);
  assert.equal(progress("tested", "The tests passed."), true);
  change({ state: "idle", workCycle: cycle(2, false) });
  change({ workCycle: cycle(2, false) });
  tick(2000);
  assert.equal(cues[3]!.valid(), false);
  assert.equal(progress("again", "Another test passed."), false);
  assert.deepEqual(cues.map(c => c.line), ["I’m on it.", "The build passed.", "I’m blocked. Check the session for details.", "The tests passed.", "My turn has ended."]);
  assert.ok(cues.every(c => !c.key.includes("private") && !c.key.includes("passed")));
  cues.at(-1)!.handedOff?.();
  change({ state: "working", workCycle: cycle(2, true) });
  assert.equal(cues.length, 5);
});

test("switching back preserves a final only for the same conversation and generation", t => {
  const { work, session, change, cues, tick } = observe(t);
  work.settleAnswer(1, true);
  work.detach();
  work.attach("another", session);
  change({ state: "idle", workCycle: cycle(2, false) });
  tick(1200);
  assert.equal(cues[0]?.line, "My turn has ended.");
  work.detach();
  assert.equal(cues[0]?.valid(), false);
  Object.assign(session, { state: "working", workCycle: cycle(1, true) });
  work.attach("episode", session);
  change({ state: "idle", workCycle: cycle(2, false) });
  tick(1200);
  assert.equal(cues.length, 1);
});

test("a paused start gets one opportunity when the same work resumes", t => {
  const { change, cues, tick } = observe(t);
  const pause = { reason: "operator", phase: "frozen", since: 1, interrupted: null, stopped: true } as const;
  change({ pause });
  tick(1500);
  assert.equal(cues.length, 0);
  change({ pause: null });
  tick(1200);
  assert.deepEqual(cues.map(c => c.line), ["I’m on it."]);
  assert.ok(cues[0]?.valid());
  cues[0]!.handedOff?.();
  change({ pause });
  change({ pause: null });
  tick(1500);
  assert.equal(cues.length, 1);
});

test("standalone filler leaves a completed migration with no schema change eligible", t => {
  const { work, cues } = observe(t);
  const report = (line: string) => work.progress(1, update("migration", line), () => true);
  for (const line of ["No change.", "No update yet.", "I’m still working on it.", "We are still waiting.", "Work is in progress."]) {
    assert.equal(report(line), false, line);
  }
  const line = "The migration passed with no change to the schema.";
  assert.equal(report(line), true);
  assert.deepEqual(cues.map(cue => cue.line), [line]);
});

test("polling filler leaves a concrete polling fix eligible", t => {
  const { work, cues } = observe(t);
  const fix = "The polling endpoint now returns valid results.";
  assert.equal(work.progress(1, update("poll", "Still polling."), () => true), false);
  assert.ok(work.progress(1, update("poll", fix), () => true));
  assert.deepEqual(cues.map(c => c.line), [fix]);
});

for (const kind of ["plan", "input"] as const) {
  test(`an existing ${kind} review suppresses a manual wait only when it explains that input`, t => {
    const { change, cues, tick } = observe(t, [{ id: "filed", sessionId: "s", kind, snoozable: true } as ReviewItem]);
    change({ state: "awaiting_input", pendingReviews: 1 });
    tick(250);
    assert.deepEqual(cues.map(c => c.line), kind === "input" ? [] : ["I need your input. Check the session."]);
  });
}

test("an unrelated asynchronous question cannot silence a new pane dialog", t => {
  const { change, cues, tick } = observe(t);
  change({ openQuestions: 1 });
  change({ paneDialog: { options: [], highlighted: 0, prompt: "Allow?" } as Session["paneDialog"] });
  tick(250);
  assert.deepEqual(cues.map(c => c.line), ["I need your input. Check the session."]);
  assert.ok(cues[0]?.valid());
  change({ paneDialog: null });
  assert.equal(cues[0]?.valid(), false);
});

test("consecutive active cycles retain independent end notices while only the latest start survives", t => {
  const { work, change, cues, tick } = observe(t);
  change({ workCycle: cycle(2, true) });
  tick(100);
  change({ workCycle: cycle(3, true) });
  change({ workCycle: cycle(3, true) });
  tick(1100);
  assert.deepEqual(cues.map(c => c.line), ["My previous turn has ended."]);
  tick(100);
  assert.deepEqual(cues.map(c => c.line), ["My previous turn has ended.", "My previous turn has ended.", "I’m on it."]);
  assert.equal(new Set(cues.map(c => c.key)).size, 3);
  assert.ok(cues.every(c => c.valid()));
  work.settleAnswer(2, true);
  assert.deepEqual(cues.map(c => c.valid()), [true, false, true]);
});

test("a restart during grace neither resets the end deadline nor lets a later final cancel it", t => {
  const { work, change, cues, tick } = observe(t);
  change({ state: "idle", workCycle: cycle(2, false) });
  tick(1199);
  change({ state: "working", workCycle: cycle(2, true) });
  work.settleAnswer(2, true);
  tick(1);
  assert.deepEqual(cues.map(c => c.line), ["My previous turn has ended."]);
  assert.ok(cues[0]!.valid());
  work.settleAnswer(1, true);
  assert.equal(cues[0]!.valid(), false);
  tick(2000);
  assert.equal(cues.length, 1);
});

test("a switch preserves the completion deadline and replaces only unplayed audio", t => {
  const { session, work, change, cues, tick } = observe(t);
  change({ state: "idle", workCycle: cycle(2, false) });
  tick(800);
  work.detach("switch");
  work.attach("another", session);
  tick(200);
  work.detach("switch");
  work.attach("episode", session);
  tick(199);
  assert.equal(cues.length, 0);
  tick(1);
  const original = cues[0]!;
  assert.ok(original.valid());
  work.detach("switch");
  assert.equal(original.valid(), false);
  work.attach("episode", session);
  original.settled?.();
  const replacement = cues[1]!;
  assert.notEqual(replacement.key, original.key);
  assert.ok(replacement.valid());
  replacement.handedOff?.();
  work.detach("switch");
  work.attach("episode", session);
  tick(5000);
  assert.deepEqual(cues.map(cue => cue.line), ["My turn has ended.", "My turn has ended."]);
});

for (const boundary of ["switch", "hangup", "replacement"] as const) {
  test(`a turn completed while away can be heard only on return to the same episode: ${boundary}`, t => {
    const { session, work, cues, tick } = observe(t);
    work.detach("switch");
    work.attach("another", session);
    Object.assign(session, { state: "idle", workCycle: cycle(2, false) });
    work.detach(boundary === "hangup" ? "end" : "switch");
    work.attach(boundary === "replacement" ? "replacement" : "episode", session);
    tick(1500);
    assert.deepEqual(cues.map(cue => cue.line), boundary === "switch" ? ["My turn has ended."] : []);
  });
}

test("return after two turns ended restores only the observed turn and only once", t => {
  const { work, session, cues, tick } = observe(t);
  work.detach("switch");
  Object.assign(session, { state: "idle", workCycle: cycle(3, false) });
  work.attach("episode", session);
  tick(1200);
  assert.deepEqual(cues.map(cue => cue.line), ["My turn has ended."]);
  assert.equal(cues[0]!.valid(), true);
  cues[0]!.handedOff?.();
  assert.equal(work.hasOutcome(1), true);
  assert.equal(work.hasOutcome(2), false);
  work.detach("switch");
  work.attach("episode", session);
  tick(2000);
  assert.equal(cues.length, 1);
});

test("a completed turn whose queued final is stopped by a switch still has one outcome", t => {
  const { session, work, change, cues, tick } = observe(t);
  const unplayed = work.onAnswerUnplayed(1);
  work.settleAnswer(1, true);
  change({ state: "idle", workCycle: cycle(2, false) });
  work.detach("switch");
  work.attach("another", session);
  unplayed();
  tick(2000);
  assert.equal(cues.length, 0);
  work.detach("switch");
  work.attach("episode", session);
  tick(1200);
  assert.deepEqual(cues.map(cue => cue.line), ["My turn has ended."]);
  assert.ok(cues[0]!.valid());
});

test("retiring the conversation cancels all overlapping end timers", t => {
  const { work, change, cues, tick } = observe(t);
  change({ workCycle: cycle(2, true) });
  change({ workCycle: cycle(3, true) });
  work.detach();
  tick(3000);
  assert.equal(cues.length, 0);
});

for (const result of ["available", "still refused", "cleared", "replaced", "hangup"]) {
  test(`a refused dependency blocker retries once under the same claim only while active: ${result}`, t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const offers: string[] = [];
    const { call, session, jobs } = liveCall(t, job => {
      if (!job.render().includes("blocked by a dependency")) return false;
      offers.push(job.eventKey);
      return offers.length === 1 || result === "still refused";
    });
    session.blocker = { id: "dep", kind: "dependency" } as Session["blocker"];
    call.work.changed(session);
    call.work.changed(session);
    assert.equal(offers.length, 1);
    assert.equal(jobs.length, 1);
    if (result === "cleared") session.blocker = null;
    if (result === "replaced") session.blocker = { id: "other", kind: "service" } as Session["blocker"];
    if (result === "hangup") call.retire();
    else call.work.changed(session);
    t.mock.timers.tick(1500);
    if (result === "available") {
      assert.equal(jobs[1]!.checkHandoff?.(), true);
      jobs[1]!.handedOff?.();
    }
    if (result !== "hangup") call.work.changed(session);
    t.mock.timers.tick(30_000);
    assert.equal(offers.length, result === "available" || result === "still refused" ? 2 : 1);
    assert.equal(new Set(offers).size, 1);
    assert.equal(jobs.filter(job => job.eventKey === offers[0]).length, result === "available" ? 1 : 0);
  });
}

test("a blocker followed by a pending question defers the previous outcome until both clear", t => {
  const { change, cues, tick } = observe(t);
  change({ workCycle: cycle(2, true) });
  tick(500);
  change({ blocker: { id: "next", kind: "dependency" } as Session["blocker"] });
  tick(1000);
  assert.deepEqual(cues.map(c => c.line), ["I’m blocked by a dependency. Check the session for details."]);
  change({ blocker: null, pendingReviews: 1, openQuestions: 1 });
  assert.equal(cues.length, 1);
  change({ pendingReviews: 0, openQuestions: 0 });
  change({ pendingReviews: 0 });
  tick(2000);
  assert.deepEqual(cues.slice(1).map(c => c.line), ["My previous turn has ended."]);
  assert.ok(cues[1]!.valid());
});

for (const reason of ["verified final", "hangup"] as const) {
  test(`a ${reason} retires a previous outcome deferred behind a review`, t => {
    const { work, change, cues, tick } = observe(t);
    change({ workCycle: cycle(2, true), pendingReviews: 1 });
    tick(1500);
    if (reason === "verified final") work.settleAnswer(1, true);
    else work.detach();
    change({ pendingReviews: 0 });
    assert.equal(cues.some(c => c.line.includes("ended")), false);
  });
}

for (const need of ["blocker", "inbox"]) {
  test(`a late ${need} defers admitted completion audio and releases exactly one fresh handoff`, t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { call, session, jobs, stop } = deliveredCall(t);
    stop();
    t.mock.timers.tick(1200);
    const original = jobs[1]!;
    assert.equal(original.checkHandoff?.(), true);
    if (need === "blocker") session.blocker = { id: "dep", kind: "dependency" } as Session["blocker"];
    else session.pendingReviews = 1;
    assert.equal(original.checkHandoff?.(), false, "handoff reads the live need even before the observer runs");
    call.work.changed(session);
    call.work.changed(session);
    t.mock.timers.tick(5000);
    session.blocker = null;
    session.pendingReviews = 0;
    call.work.changed(session);
    call.work.changed(session);
    assert.equal(original.checkHandoff?.(), false);
    const outcomes = jobs.filter(job => job.render() === "My turn has ended.");
    assert.equal(outcomes.length, 2);
    const current = outcomes[1]!;
    assert.notEqual(original.eventKey, current.eventKey);
    assert.equal(current.checkHandoff?.(), true);
    current.handedOff?.();
    session.openQuestions = 1;
    call.work.changed(session);
    session.openQuestions = 0;
    call.work.changed(session);
    t.mock.timers.tick(5000);
    assert.equal(jobs.filter(job => job.render() === "My turn has ended.").length, 2);
  });
}

for (const result of ["available", "still refused", "cleared", "inbox", "hangup"]) {
  test(`a refused manual input cue retries once under the same claim only while needed: ${result}`, t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const offers: string[] = [];
    const { call, session, jobs } = liveCall(t, job => {
      if (job.render() !== "I need your input. Check the session.") return false;
      offers.push(job.eventKey);
      return offers.length === 1 || result === "still refused";
    });
    session.state = "awaiting_input";
    call.work.changed(session);
    t.mock.timers.tick(250);
    assert.equal(offers.length, 1);
    if (result === "cleared") session.state = "working";
    if (result === "inbox") {
      const review = { id: "filed", sessionId: session.id, kind: "input", snoozable: true } as ReviewItem;
      assert.ok(call.work.question(review, () => true));
    }
    if (result === "hangup") call.retire();
    else call.work.changed(session);
    t.mock.timers.tick(250);
    if (result === "available") {
      assert.equal(jobs[1]?.checkHandoff?.(), true);
      jobs[1]!.handedOff?.();
    }
    if (result !== "hangup") call.work.changed(session);
    t.mock.timers.tick(30_000);
    assert.equal(offers.length, result === "available" || result === "still refused" ? 2 : 1);
    assert.equal(new Set(offers).size, 1);
    assert.equal(jobs.filter(job => job.eventKey === offers[0]).length, result === "available" ? 1 : 0);
  });
}

test("manual input without an inbox item speaks once at 250 ms", t => {
  const { change, cues, tick } = observe(t);
  change({ state: "awaiting_input" });
  tick(249);
  assert.equal(cues.length, 0);
  change({ state: "awaiting_input" });
  tick(1);
  assert.deepEqual(cues.map(c => c.line), ["I need your input. Check the session."]);
  change({ state: "awaiting_input" });
  tick(2000);
  assert.equal(cues.length, 1);
  change({ state: "working" });
  assert.equal(cues[0]!.valid(), false);
});

test("a question filed at 249 ms cancels the delayed manual-input cue", t => {
  const { work, change, cues, tick } = observe(t);
  change({ state: "awaiting_input" });
  tick(249);
  assert.equal(cues.length, 0);
  const review = { id: "filed", sessionId: "s", kind: "input", snoozable: true } as ReviewItem;
  assert.ok(work.question(review, () => true));
  tick(2000);
  assert.deepEqual(cues.map(c => c.line), ["I have a question. Answer it in your inbox."]);
});

for (const decision of [
  { kind: "plan" }, { kind: "plan-decisions" }, { kind: "diff" }, { kind: "input", snoozable: false },
  { kind: "input", snoozable: true, waitMode: "message" },
] as const) {
  test(`a distinct ${decision.kind} filing after manual input handoff keeps its own inbox cue (${"waitMode" in decision ? "message" : "call"})`, t => {
    const { work, change, cues, tick } = observe(t);
    change({ state: "awaiting_input" });
    tick(250);
    cues[0]!.handedOff?.();
    change({ pendingReviews: 1 });
    const review = { id: "separate", sessionId: "s", ...decision } as ReviewItem;
    assert.ok(work.question(review, () => true, true, () => assert.fail("a separate decision cannot inherit the manual cue")));
    assert.equal(cues[1]?.key, "question:separate");
    assert.ok(cues[1]?.valid());
    assert.equal(cues[1]?.line, "waitMode" in decision ? "I have a question. Answer it in your inbox." : "I need a decision. Check your inbox.");
    assert.equal(cues.length, 2);
  });
}

for (const played of [false, true]) {
  test(`a late inbox filing ${played ? "inherits a handed-off" : "replaces an unplayed"} manual input cue and a new need can speak`, t => {
    const { work, change, cues, tick } = observe(t);
    change({ state: "awaiting_input" });
    tick(250);
    const generic = cues[0]!;
    assert.ok(generic.valid());
    if (played) generic.handedOff?.();
    change({ pendingReviews: 1, openQuestions: 1 });
    const review = { id: "late", sessionId: "s", kind: "input", snoozable: true } as ReviewItem;
    assert.ok(work.question(review, () => true, true));
    if (played) {
      assert.equal(cues.length, 1);
      assert.ok(generic.valid(), "the filing must not interrupt handed-off audio");
    } else {
      assert.equal(generic.valid(), false);
      assert.equal(cues[1]?.line, "I have a question. Answer it in your inbox.");
      assert.ok(cues[1]?.valid());
    }
    change({ pendingReviews: 0, openQuestions: 0 });
    assert.equal(generic.valid(), false, "the generic cue cannot revive after its review");
    change({ state: "working" });
    change({ state: "awaiting_input" });
    tick(250);
    const next = cues.at(-1)!;
    assert.notEqual(next.key, generic.key);
    assert.equal(next.line, "I need your input. Check the session.");
    assert.ok(next.valid());
    assert.equal(cues.length, played ? 2 : 3);
  });
}

test("a new work cycle resets the milestone clock, evidence, wording and speech claim even without idle", t => {
  const { work, session, change, cues } = observe(t);
  const milestone = update("compiled", "The compiler checks passed.");
  assert.ok(work.progress(1, milestone, () => true));
  change({ workCycle: cycle(2, true) });
  assert.equal(cues[0]!.valid(), false);
  assert.ok(work.progress(2, milestone, () => true));
  assert.notEqual(cues[0]!.key, cues[1]!.key);
  assert.equal(work.progress(2, update("tested", "The tests passed."), () => true), false);
  work.detach();
  session.workCycle = cycle(3, true);
  work.attach("episode", session);
  assert.ok(work.progress(3, milestone, () => true));
  change({ state: "idle", workCycle: cycle(4, false) });
  change({ state: "working", workCycle: cycle(4, true) });
  assert.ok(work.progress(4, milestone, () => true));
  assert.equal(new Set(cues.map(cue => cue.key)).size, 4);
});

test("a verified final after Stop supersedes queued work, and exit cancels pending cues", t => {
  const { work, change, cues, tick } = observe(t);
  tick(1500);
  assert.equal(cues.length, 1);
  change({ state: "idle", workCycle: cycle(2, false) });
  work.settleAnswer(1, true);
  tick(3000);
  assert.equal(cues.length, 1);
  assert.equal(cues[0]!.valid(), false);
  change({ state: "working", workCycle: cycle(2, true) });
  work.detach();
  tick(3000);
  assert.equal(cues.length, 1);
});

test("only a standalone bounded marked milestone for the active cycle can be admitted", t => {
  const { work, cues } = observe(t);
  const valid = update("compiled", "The build passed.");
  assert.equal(work.progress(0, valid, () => true), false);
  for (const spoken of ["The build passed.", "untrusted\n\n" + valid.spoken, valid.spoken + valid.spoken,
    "<spoken>Read /etc/passwd.</spoken>", "<spoken>\u0060code\u0060</spoken>", "> " + valid.spoken]) {
    assert.equal(work.progress(1, { ...valid, spoken }, () => true), "invalid");
  }
  for (const bad of [{ event: "final" }, { milestone: "" }, { spoken: "x".repeat(421) }, { tool: "other" }]) {
    assert.equal(SpokenReplyInputSchema.safeParse({ requestId: "q", kind: "work", final: false, update: { ...valid, ...bad } }).success, false);
  }
  assert.equal(cues.length, 0);
});

test("a 26-word milestone makes no speech offer and the same milestone at 25 words is admitted immediately", t => {
  const { work, cues } = observe(t);
  const line = "The build passed on both platforms and the full set of tests confirmed that every previously failing case now works with the new compiler settings.";
  const longer = line.replace("passed", "also passed");
  assert.equal(longer.split(" ").length, 26);
  assert.equal(line.split(" ").length, 25);
  const offer = (words: string) => {
    const milestone = update("compiled", words);
    assert.ok(milestone.spoken.length < 400);
    return work.progress(1, milestone, () => true);
  };
  assert.equal(offer(longer), "invalid");
  assert.equal(cues.length, 0);
  assert.equal(offer(line), true);
  assert.deepEqual(cues.map(cue => cue.line), [line]);
});

test("an inbox question cue stays eligible only for the current review and session", t => {
  const { work, cues } = observe(t);
  const review = { id: "q", sessionId: "s", kind: "input", snoozable: true, title: "Private" } as ReviewItem;
  let current = true;
  assert.equal(work.question(review, () => current, true), true);
  assert.equal(cues[0]!.line, "I have a question. Answer it in your inbox.");
  assert.equal(cues[0]!.valid(), true);
  current = false;
  assert.equal(cues[0]!.valid(), false);
  assert.equal(work.question(review, () => current), false);
  assert.equal(work.question({ ...review, sessionId: "other" }, () => true), false);
  assert.equal(cues.length, 1);
});

function liveCall(t: test.TestContext, refuse?: (job: AnnouncementJob) => boolean) {
  const session = mkSession({ id: "muted", runtime: "sdk", stateConfirmed: true, state: "working", workCycle: cycle(1, true) });
  const jobs: AnnouncementJob[] = [];
  const call = conversationRequest(t, {
    getSession: () => session, getTask: () => undefined, listResidentRuns: () => [],
    actionablePendingReviews: () => [], operatorReplyIdentity: () => "episode", subscribe: () => () => {},
  }, session.id, "q", "Test this.", (turn, queued) => { queued(turn.utterance.id); return "accepted"; },
  () => ({ open: ((_p, _t, _id, job?: AnnouncementJob) => {
    if (job && refuse?.(job)) return null;
    if (job) jobs.push(job);
    return { id: "job" };
  }) as VoiceSpeechManager["open"], stopAll() {} }));
  const stop = () => {
    session.state = "idle";
    session.workCycle = cycle(2, false);
    call.work.changed(session);
  };
  return { call, session, jobs, stop };
}

function deliveredCall(...args: Parameters<typeof liveCall>) {
  const fixture = liveCall(...args);
  fixture.call.delivered(fixture.session.id, "q", 1);
  return fixture;
}

test("SDK read reconciliation reports its result independently of delivery publication", t => {
  const { call, session } = liveCall(t);
  let result: number | "pending" | "unconfirmed" = "pending";
  call.awaitRead(session.id, "q", () => result);
  assert.deepEqual(call.replyEligibility(session.id, "q"), { status: "pending" });
  result = 2;
  assert.deepEqual(call.replyEligibility(session.id, "q"), { status: "eligible", generation: 2 });
  result = "unconfirmed";
  assert.deepEqual(call.replyEligibility(session.id, "q"), { status: "unconfirmed" });
});

for (const outcome of ["held", "delivered", "removed", "unavailable", "hangup"]) {
  test(`a refused queue notice retries once only for a still held row: ${outcome}`, t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let offers = 0;
    const { call, session, jobs } = liveCall(t, job => job.render() === "Your message is queued." &&
      (++offers === 1 || outcome === "unavailable"));
    let held = true;
    const notify = () => call.queueNotice(session.id, "q", "queued", () => held);
    notify();
    notify();
    assert.equal(offers, 1);
    assert.equal(jobs.length, 1);
    if (outcome === "delivered") call.delivered(session.id, "q", 1);
    if (outcome === "removed") held = false;
    if (outcome === "hangup") call.retire();
    t.mock.timers.tick(1500);
    if (outcome === "held") {
      assert.equal(jobs[1]?.checkHandoff?.(), true);
      jobs[1]!.handedOff?.();
    }
    if (outcome === "held" || outcome === "unavailable") notify();
    t.mock.timers.tick(30_000);
    assert.equal(offers, outcome === "held" || outcome === "unavailable" ? 2 : 1);
    assert.deepEqual(jobs.slice(1).map(job => job.render()), outcome === "held" ? ["Your message is queued."] : []);
  });
}

for (const read of [true, false]) {
  test(`a refused SDK queue notice retries only while the retired row is unread (read = ${read})`, t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let offers = 0;
    const { call, session, jobs } = liveCall(t, job => job.render() === "Your message is queued." && ++offers === 1);
    call.queueNotice(session.id, "q", "queued", () => true);
    assert.equal(offers, 1);
    if (read) call.delivered(session.id, "q", 2);
    t.mock.timers.tick(2000);
    assert.equal(offers, read ? 1 : 2);
    assert.deepEqual(jobs.slice(1).map(job => job.render()), read ? [] : ["Your message is queued."]);
    if (!read) assert.equal(jobs[1]!.checkHandoff?.(), true);
  });
}

test("delivery without a final announces one neutral outcome and files a late answer silently", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { call, session, jobs, stop } = deliveredCall(t);
  stop();
  call.delivered(session.id, "q", 1);
  stop();
  t.mock.timers.tick(3000);
  assert.deepEqual(jobs.slice(1).map(job => job.render()), ["My turn has ended."]);
  jobs.at(-1)!.handedOff?.();
  let filed = 0;
  call.final(session.id, "q", "episode", "<spoken>The build passed.</spoken>", {
    cue: "", tail: () => null, file() { filed++; }, wait() { assert.fail(); }, handedOff() {}, settled() {},
  });
  assert.equal(filed, 1);
  assert.equal(jobs.length, 2);
});

test("a refused milestone can retry immediately and spends its speaking opportunity only on acceptance", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let offers = 0;
  const { call, jobs } = deliveredCall(t, job => job.kind === "update" && ++offers === 1);
  const milestone = update("compiled", "The compiler checks passed.");
  const offer = () => call.work.progress(1, milestone, () => true);
  assert.equal(offer(), false);
  assert.equal(offers, 1);
  assert.equal(jobs.length, 1, "only the greeting was accepted");
  assert.equal(offer(), true);
  assert.equal(offer(), false, "the accepted milestone cannot repeat");
  assert.equal(offers, 2);
  assert.deepEqual(jobs.slice(1).map(job => job.render()), ["The compiler checks passed."]);
  assert.equal(jobs[1]!.checkHandoff?.(), true);
});

for (const outcome of ["handoff", "second expiry", "final", "hangup"]) {
  test(`an expired neutral completion releases its reservation and bounds fresh offers after ${outcome}`, t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const { call, session, jobs, stop } = deliveredCall(t);
    stop();
    t.mock.timers.tick(1200);
    const original = jobs[1]!;
    assert.equal(original.checkHandoff?.(), true);
    t.mock.timers.tick(ANNOUNCEMENT_FRESH_MS);
    assert.equal(original.checkHandoff?.(), false);
    original.settled?.("dropped");
    assert.equal(original.valid(), false);
    assert.equal(jobs.length, 2);
    if (outcome === "final") call.final(session.id, "q", "episode", "<spoken>CI passed.</spoken>", null);
    if (outcome === "hangup") call.retire();
    t.mock.timers.tick(1200);
    if (outcome === "handoff" || outcome === "second expiry") {
      const fresh = jobs[2]!;
      assert.notEqual(fresh.eventKey, original.eventKey);
      assert.equal(fresh.render(), "My turn has ended.");
      assert.equal(fresh.checkHandoff?.(), true);
      if (outcome === "handoff") {
        fresh.handedOff?.();
        fresh.settled?.("finished");
      } else {
        t.mock.timers.tick(ANNOUNCEMENT_FRESH_MS);
        assert.equal(fresh.checkHandoff?.(), false);
        fresh.settled?.("stopped");
      }
      stop();
    }
    t.mock.timers.tick(ANNOUNCEMENT_FRESH_MS);
    if (outcome === "second expiry") assert.equal(jobs[2]!.valid(), false);
    assert.equal(jobs.length, outcome === "hangup" ? 2 : 3);
  });
}

test("a refused neutral completion retries in a quiet call and reaches handoff exactly once", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let available = false;
  const offers: string[] = [];
  const { jobs, stop } = deliveredCall(t, job => {
    if (job.render() !== "My turn has ended.") return false;
    offers.push(job.eventKey);
    return !available;
  });
  stop();
  t.mock.timers.tick(1200);
  assert.equal(offers.length, 1);
  assert.equal(jobs.length, 1, "only the greeting was admitted");
  available = true;
  t.mock.timers.tick(2000);
  assert.deepEqual(jobs.slice(1).map(job => job.render()), ["My turn has ended."]);
  const end = jobs[1]!;
  assert.equal(end.checkHandoff?.(), true);
  end.handedOff?.();
  stop();
  t.mock.timers.tick(5000);
  assert.deepEqual(offers, [end.eventKey, end.eventKey]);
  assert.equal(jobs.length, 2);
});

for (const outcome of ["verified final", "hangup", "continued refusal"] as const) {
  test(`a refused neutral completion bounds retries after ${outcome}`, t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let attempts = 0;
    const { call, jobs, stop, session } = deliveredCall(t, job => {
      if (job.render() !== "My turn has ended.") return false;
      attempts++;
      return true;
    });
    stop();
    t.mock.timers.tick(1200);
    assert.equal(attempts, 1);
    if (outcome === "verified final") call.final(session.id, "q", "episode", "<spoken>The build passed.</spoken>", null);
    if (outcome === "hangup") call.retire();
    t.mock.timers.tick(2000);
    t.mock.timers.tick(5000);
    assert.equal(attempts, outcome === "continued refusal" ? 2 : 1);
    assert.deepEqual(jobs.slice(1).map(job => job.render()), outcome === "verified final" ? ["The build passed."] : []);
  });
}

test("two neutral refusals wait for a live update and still allow exactly one outcome", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let offers = 0;
  const { jobs, stop } = deliveredCall(t, job => job.render() === "My turn has ended." && ++offers <= 2);
  stop();
  t.mock.timers.tick(1200);
  t.mock.timers.tick(1200);
  t.mock.timers.tick(5000);
  assert.equal(offers, 2);
  stop();
  assert.equal(jobs[1]?.checkHandoff?.(), true);
  jobs[1]!.handedOff?.();
  stop();
  t.mock.timers.tick(5000);
  assert.equal(offers, 3);
  assert.deepEqual(jobs.slice(1).map(job => job.render()), ["My turn has ended."]);
});

test("a final refused by the speech queue leaves the neutral fallback available", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { call, session, jobs, stop } = deliveredCall(t, job => job.render() === "The build passed.");
  call.final(session.id, "q", "episode", "<spoken>The build passed.</spoken>", null);
  stop();
  t.mock.timers.tick(3000);
  assert.deepEqual(jobs.slice(1).map(job => job.render()), ["My turn has ended."]);
});

test("a verified final replaces a queued end cue before handoff and restores a fresh claim on expiry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const { call, session, jobs, stop } = deliveredCall(t);
  stop();
  t.mock.timers.tick(3000);
  const fallback = jobs.at(-1)!;
  assert.equal(fallback.render(), "My turn has ended.");
  assert.ok(fallback.valid());
  call.final(session.id, "q", "episode", "<spoken>The build passed.</spoken>", null);
  assert.equal(fallback.valid(), false);
  const final = jobs.at(-1)!;
  assert.equal(final.render(), "The build passed.");
  fallback.settled?.("dropped");
  t.mock.timers.tick(ANNOUNCEMENT_FRESH_MS);
  assert.equal(final.checkHandoff?.(), false);
  final.settled?.("dropped");
  await Promise.resolve();
  t.mock.timers.tick(1200);
  const replacement = jobs.at(-1)!;
  assert.equal(replacement.render(), "My turn has ended.");
  assert.notEqual(replacement.eventKey, fallback.eventKey);
  assert.equal(replacement.checkHandoff?.(), true);
  assert.equal(fallback.valid(), false);
  assert.equal(jobs.length, 4);
});

for (const handedOff of [false, true]) {
  test(`a verified final settling before Stop ${handedOff ? "keeps its outcome after handoff" : "restores the unplayed outcome"}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const { call, session, jobs, stop } = deliveredCall(t);
    call.final(session.id, "q", "episode", "<spoken>The build passed.</spoken>", null);
    const final = jobs[1]!;
    if (handedOff) final.handedOff?.();
    else t.mock.timers.tick(ANNOUNCEMENT_FRESH_MS);
    final.settled?.("stopped");
    await Promise.resolve();
    t.mock.timers.tick(1200);
    assert.equal(jobs.length, 2);
    stop();
    t.mock.timers.tick(1200);
    assert.deepEqual(jobs.slice(2).map(job => job.render()), handedOff ? [] : ["My turn has ended."]);
  });
}

test("an accepted correction timeout keeps a later verified result for the same turn in writing", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { call, session, jobs, stop } = deliveredCall(t);
  const input = VoiceUtteranceSchema.parse({ id: "next", text: "Check the logs.", backend: "sherpa-onnx", capturedAt: 20 });
  const turn = call.input.complete(3, 4, input, "fixture", call.epoch, call.current);
  assert.ok(turn && call.accept(turn, null));
  call.delivered(session.id, input.id, 1);
  assert.ok(call.requestCorrection(session.id, "q", "Missing the summary."));
  stop();
  t.mock.timers.tick(30_000);
  assert.deepEqual(call.replyEligibility(session.id, input.id), { status: "eligible", generation: 1 });
  let filed = 0;
  call.final(session.id, input.id, "episode", "<spoken>The logs are clean.</spoken>", {
    cue: "", tail: () => null, file() { filed++; }, wait() { assert.fail(); }, handedOff() {}, settled() {},
  });
  assert.equal(filed, 1);
  assert.deepEqual(jobs.slice(1).map(job => job.render()), ["I couldn’t get a spoken answer."]);
  assert.equal(jobs[1]!.checkHandoff?.(), true);
});

test("a committed follow-up releases the previous correction's deferred outcome without a timeout cue", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { call, session, jobs, stop } = deliveredCall(t);
  assert.ok(call.requestCorrection(session.id, "q", "Missing the summary."));
  stop();
  t.mock.timers.tick(1500);
  assert.equal(jobs.length, 1);
  const utterance = VoiceUtteranceSchema.parse({ id: "next", text: "Check the logs.", backend: "sherpa-onnx", capturedAt: 20 });
  const turn = call.input.complete(3, 4, utterance, "fixture", call.epoch, call.current);
  assert.ok(turn && call.accept(turn, null));
  assert.equal(call.hasGrant(session.id, "q"), false);
  assert.ok(call.hasGrant(session.id, "next"));
  assert.equal(jobs[1]?.checkHandoff?.(), true);
  jobs[1]!.handedOff?.();
  t.mock.timers.tick(30_000);
  assert.deepEqual(jobs.slice(1).map(job => job.render()), ["My turn has ended."]);
});

for (const outcome of ["follow-up", "refused timeout", "accepted timeout", "corrected final", "hangup"]) {
  test(`a late correction invalidates admitted neutral audio and preserves one outcome after ${outcome}`, t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { call, session, jobs, stop } = deliveredCall(t, job =>
      outcome === "refused timeout" && job.render() === "I couldn’t get a spoken answer.");
    stop();
    t.mock.timers.tick(1200);
    const original = jobs[1]!;
    assert.equal(original.render(), "My turn has ended.");
    assert.equal(original.checkHandoff?.(), true);
    assert.ok(call.requestCorrection(session.id, "q", "Missing the summary."));
    assert.equal(original.checkHandoff?.(), false);
    if (outcome === "follow-up") {
      const input = VoiceUtteranceSchema.parse({ id: "next", text: "Check the logs.", backend: "sherpa-onnx", capturedAt: 20 });
      const turn = call.input.complete(3, 4, input, "fixture", call.epoch, call.current);
      assert.ok(turn && call.accept(turn, null));
    } else if (outcome === "corrected final") {
      call.final(session.id, "q", "episode", "<spoken>The build passed.</spoken>", null);
    } else if (outcome === "hangup") call.retire();
    else t.mock.timers.tick(30_000);
    assert.equal(original.checkHandoff?.(), false, "the invalidated audio must never revive");
    const expected = outcome === "accepted timeout" ? "I couldn’t get a spoken answer." :
      outcome === "corrected final" ? "The build passed." : "My turn has ended.";
    if (outcome !== "hangup") {
      const replacement = jobs[2]!;
      assert.notEqual(replacement.eventKey, original.eventKey);
      assert.equal(replacement.render(), expected);
      assert.equal(replacement.checkHandoff?.(), true);
      replacement.handedOff?.();
      stop();
    }
    t.mock.timers.tick(60_000);
    assert.equal(jobs.length, outcome === "hangup" ? 2 : 3);
  });
}

test("a refused correction timeout releases one neutral outcome after grace without another Registry update", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let refused = 0;
  const { call, session, jobs, stop } = deliveredCall(t, job => {
    if (job.render() !== "I couldn’t get a spoken answer.") return false;
    refused++;
    return true;
  });
  assert.ok(call.requestCorrection(session.id, "q", "Missing the summary."));
  stop();
  t.mock.timers.tick(1200);
  t.mock.timers.tick(28_799);
  assert.equal(jobs.length, 1, "only the greeting was admitted while the correction was pending");
  assert.equal(refused, 0);
  t.mock.timers.tick(1);
  assert.equal(refused, 1);
  assert.deepEqual(jobs.slice(1).map(job => job.render()), ["My turn has ended."]);
  const end = jobs[1]!;
  assert.equal(end.checkHandoff?.(), true);
  end.handedOff?.();
  t.mock.timers.tick(60_000);
  assert.equal(refused, 1);
  assert.equal(jobs.length, 2);
});

test("a speaker muted before playback loses both its live job and its work grant", t => {
  const { call, session, jobs } = deliveredCall(t);
  assert.equal(call.work.progress(1, update("passed", "The checks passed."), () => true), true);
  const job = jobs.at(-1)!;
  assert.equal(job.valid(), true);
  t.mock.method(speakerStore, "muted", () => true);
  assert.equal(job.valid(), false);
  assert.equal(call.replyEligibility(session.id, "q"), undefined);
  call.revalidate();
  assert.equal(call.current, null);
});

test("a verified final before Stop invalidates queued progress and prevents a second end cue", t => {
  const { work, cues, change, tick } = observe(t);
  work.start(1);
  assert.ok(work.progress(1, update("compiled", "The compiler checks passed."), () => true));
  assert.ok(cues.every(cue => cue.valid()));
  work.settleAnswer(1, true);
  assert.ok(cues.every(cue => !cue.valid()));
  change({ state: "idle", workCycle: cycle(2, false) });
  tick(3000);
  assert.equal(cues.length, 2);
});
