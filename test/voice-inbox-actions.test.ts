import assert from "node:assert/strict";
import test from "node:test";
import { INBOX_ACTIONS } from "../src/shared/inbox.ts";
import { spokenInboxAction } from "../src/shared/voice-inbox.ts";
import type { DrawnVoiceCard, VoiceInboxEvent } from "../src/shared/voice-answers.ts";
import { act, cards, post, queued, readHeard, registry, reports, reviews, say, voiceStateStore } from "./helpers/voice-http.ts";
import { mockCaptureClock, put } from "./helpers/voice-question.ts";
import { mkTaskSummary } from "./helpers/session-fixture.ts";

test("all declared spoken forms map to their click action and click-only controls have no mapping", () => {
  for (const { id, spoken, label } of INBOX_ACTIONS) {
    const named = spoken?.named.replace("{name}, ", "").replace("...", "some words") ?? label;
    assert.equal(spokenInboxAction([id], named, false)?.action, spoken ? id : undefined, id);
    if (spoken?.whileOpen) assert.deepEqual(spokenInboxAction([id], "some words", true), { action: id, text: "some words" });
  }
  assert.deepEqual(spokenInboxAction(["reply", "mark-read"], "mark read", false), { action: "mark-read", text: "" });
});

test("named commands and follow-up dictation select their unique offer and use focus for competing offers", async t => {
  mockCaptureClock(t);
  const windowId = "mixed-inbox";
  const router = registry.voiceRouter!;
  t.after(router.openCards.connect(windowId));
  const claims: Array<[string, string, string]> = [];
  t.after(registry.subscribe(event => {
    if (event.type !== "voice_inbox_action") return;
    claims.push([event.cardId, event.action, event.text]);
    assert.ok(router.claimInbox(event.requestId));
    assert.ok(router.completeInbox(event.requestId, true));
  }));
  const open: DrawnVoiceCard[] = [
    { kind: "report", id: "first", sessionId: "sdk:Steve", focused: false, actions: ["open-report", "follow-up"] },
    { kind: "report", id: "second", sessionId: "sdk:Steve", focused: false, actions: ["open-report", "reply"] },
    { kind: "stuck", id: "stuck", sessionId: "sdk:Steve", focused: false, actions: ["message", "nudge"] },
    { kind: "stuck", id: "other-agent", sessionId: "sdk:Will", focused: false, actions: ["nudge"] },
  ];
  const focus = (id: string | null) => put("/api/voice/open-cards", { windowId, focused: true,
    cards: open.map(c => ({ ...c, focused: c.id === id })) });
  const speak = async (words: string) => {
    await say(words);
    t.mock.timers.tick(1000);
    return claims.splice(0);
  };

  await focus(null);
  assert.deepEqual(await speak("Steve, nudge"), [["stuck", "nudge", ""]]);
  await focus("stuck");
  assert.deepEqual(await speak("Steve, follow up, verify the build"), [["first", "follow-up", "verify the build"]]);
  assert.deepEqual(await speak("Steve, open report"), []);
  assert.equal(cards.at(-1)?.state, "cancelled");
  assert.deepEqual(await speak("reply, open report"), [["stuck", "message", "open report"]]);
  await focus("second");
  assert.deepEqual(await speak("Steve, open report"), [["second", "open-report", ""]]);
  assert.deepEqual(await speak("Steve, publish as scout"), []);
  assert.equal(cards.at(-1)?.detail, "The inbox action is no longer available.");
  assert.deepEqual(await speak("reply, publish as scout"), [["second", "reply", "publish as scout"]]);
  assert.deepEqual(await speak("Steve, send the results"), [["second", "reply", "send the results"]]);
  await put("/api/voice/open-cards", { windowId, focused: true, cards: [] });
  assert.deepEqual(await speak("Steve, publish as scout"), []);
  assert.equal(cards.at(-1)?.state, "cancelled");
  assert.equal(cards.at(-1)?.detail, "The inbox action is no longer available.");
  assert.deepEqual(queued("Steve"), []);
});

test("a named checkbox selection takes precedence over an eligible Inbox reply box", async t => {
  mockCaptureClock(t);
  const router = registry.voiceRouter!;
  const steve = registry.getSession("sdk:Steve")!;
  const report = await reports.post(steve, { title: "Build report", body: "Ready." });
  t.after(() => reports.markRead(report.id, "mark-read"));
  const checkbox = reviews.create(steve.id, "input", "Which checks?", "Which checks?", [{ id: "checks", question: "Which checks?",
    multiSelect: true, allowOther: true, options: [{ id: "build", label: "Build" }, { id: "lint", label: "Lint" }] }]);
  const windowId = "checkbox-and-reply";
  t.after(router.openCards.connect(windowId));
  assert.equal((await put("/api/voice/open-cards", { windowId, focused: true, cards: [
    { kind: "question", id: checkbox.id, sessionId: steve.id, focused: false },
    { kind: "report", id: report.id, sessionId: steve.id, focused: true, actions: ["reply"] },
  ] })).status, 200);

  let replyDraft: string | undefined;
  t.after(registry.subscribe(event => {
    if (event.type !== "voice_inbox_action") return;
    assert.equal(event.cardId, report.id);
    assert.equal(event.action, "reply");
    assert.ok(router.claimInbox(event.requestId));
    replyDraft = event.text;
    assert.ok(router.completeInbox(event.requestId, true));
  }));

  await say("Steve, share the build notes");
  t.mock.timers.tick(1000);
  assert.equal(replyDraft, "share the build notes", "the focused reply box accepts named dictation");
  replyDraft = undefined;

  const id = "checkbox-beside-reply";
  await say("Steve, select A B", id);
  const [answer] = router.activeAnswers();
  assert.ok(answer);
  assert.equal(answer.reviewId, checkbox.id);
  assert.deepEqual(answer.selections, [{ decisionId: "checks", selected: ["build", "lint"], other: null }]);
  const heard = (await readHeard()).find(entry => entry.id === id);
  assert.ok(heard);
  assert.equal(heard.message, undefined);
  await say("cancel");
  t.mock.timers.tick(1000);
  assert.equal(replyDraft, undefined);
  assert.deepEqual(queued("Steve"), []);
});

test("a named checkbox choice with an indeterminate clock stays out of message and Inbox reply routing", async t => {
  const now = Date.now();
  let elapsed = performance.now();
  t.mock.method(performance, "now", () => elapsed);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const router = registry.voiceRouter!;
  router.reset();
  const checkbox = reviews.create("sdk:Steve", "input", "Which checks?", "Which checks?", [{ id: "checks", question: "Which checks?",
    multiSelect: true, options: [{ id: "build", label: "Build" }, { id: "lint", label: "Lint" }] }]);

  t.mock.timers.tick(20);
  elapsed += 20;
  const capturedAt = Date.now();
  elapsed += 100;
  t.mock.timers.setTime(now - 200);
  t.mock.timers.tick(251);
  elapsed += 251;

  const actions: VoiceInboxEvent[] = [];
  t.after(registry.subscribe(event => { if (event.type === "voice_inbox_action") actions.push(event); }));
  const speak = async (id: string) => {
    await router.accept({ id, capturedAt, text: "Steve, select A B", backend: "fluidaudio", words: [] });
    assert.equal(cards.at(-1)?.id, id);
    assert.equal(cards.at(-1)?.detail, "The clock changed during capture. Say your answer again.");
    assert.equal((await act(id, "send-now")).status, 409);
    const heard = (await readHeard()).find(entry => entry.id === id);
    assert.ok(heard);
    assert.equal(heard.message, undefined);
  };
  await speak("clock-step-message");

  const windowId = "clock-step-inbox";
  t.after(router.openCards.connect(windowId));
  assert.equal((await put("/api/voice/open-cards", { windowId, focused: true, cards: [
    { kind: "question", id: checkbox.id, sessionId: "sdk:Steve", focused: false },
    { kind: "report", id: "clock-step-report", sessionId: "sdk:Steve", focused: true, actions: ["reply"] },
  ] })).status, 200);
  await speak("clock-step-reply");
  assert.deepEqual(actions, []);
  assert.deepEqual(queued("Steve"), []);
  assert.deepEqual(router.activeAnswers(), []);
  assert.equal(registry.getReview(checkbox.id)?.status, "pending");
});

test("mark read cancels, refuses ambiguity, requests the drawn button, and reads the sole report with the inbox closed", async t => {
  mockCaptureClock(t);
  const originalDelay = voiceStateStore.directive().endOfSpeechMs;
  t.after(async () => { await put("/api/voice/config", { endOfSpeechMs: originalDelay }); });
  assert.equal((await put("/api/voice/config", { endOfSpeechMs: 5000 })).status, 200);
  assert.equal(voiceStateStore.directive().endOfSpeechMs, 5000);
  const steve = registry.getSession("sdk:Steve")!;
  const first = await reports.post(steve, { title: "First report", body: "Ready." });
  await say("Steve, mark read");
  assert.equal(cards.at(-1)?.windowMs, 1000);
  assert.equal(voiceStateStore.directive().endOfSpeechMs, 500);
  t.mock.timers.tick(500);
  await say("cancel");
  assert.equal(voiceStateStore.directive().endOfSpeechMs, 5000);
  t.mock.timers.tick(1500);
  assert.equal(reports.get(first.id)?.readAt, null);
  const other = await reports.post(steve, { title: "Second report", body: "Ready too." });
  await say("Steve, mark read");
  assert.equal(cards.at(-1)?.detail, "Open the report first.");
  const windowId = "inbox-test";
  t.after(registry.voiceRouter!.openCards.connect(windowId));
  const actions: Extract<VoiceInboxEvent, { type: "voice_inbox_action" }>[] = [];
  t.after(registry.subscribe(event => { if (event.type === "voice_inbox_action") actions.push(event); }));
  await put("/api/voice/open-cards", { windowId, focused: true, cards: [
    { kind: "report", id: first.id, sessionId: steve.id, focused: false, actions: ["mark-read", "reply"] },
  ] });
  await say("Steve, mark read");
  assert.equal(reports.get(first.id)?.readAt, null);
  t.mock.timers.tick(1000);
  assert.equal(actions.length, 1);
  const [action] = actions;
  assert.ok(action);
  assert.equal(action.action, "mark-read");
  assert.equal(action.cardId, first.id);
  assert.equal(action.windowId, windowId);
  const path = `/api/voice/inbox-actions/${action.requestId}`;
  assert.equal((await post(path + "/complete", { invoked: true })).status, 409);
  assert.equal((await post(path + "/claim")).status, 200);
  assert.equal((await post(path + "/claim")).status, 409);
  assert.equal(cards.at(-1)?.state, "pending");
  assert.equal(reports.get(first.id)?.readAt, null, "claiming the button must leave the write to its click callback");
  assert.equal((await post(`/api/reports/${first.id}/read`)).status, 200);
  assert.equal((await post(path + "/complete", { invoked: true })).status, 200);
  assert.equal(cards.at(-1)?.state, "sent");
  assert.equal((await post(path + "/complete", { invoked: false })).status, 409);
  assert.equal(reports.get(other.id)?.readAt, null);
  await put("/api/voice/open-cards", { windowId, focused: true, cards: [] });
  await say("Steve, mark read", "closed-inbox");
  assert.equal((await act("closed-inbox", "send-now")).status, 200);
  assert.equal(reports.get(other.id)?.readBy, "mark-read");
});

test("speech within the open-card observation interval cannot fill, submit or run a card action", async t => {
  const now = mockCaptureClock(t);
  const start = performance.now();
  const router = registry.voiceRouter!;
  const review = reviews.create("sdk:Steve", "plan-decisions", "Plan", "Choose", [
    { id: "d", question: "Store?", options: [{ id: "a", label: "SQLite" }] },
  ]);
  const windowId = "uncertain-inbox";
  t.after(router.openCards.connect(windowId));
  t.mock.timers.tick(300);
  const response = await put("/api/voice/open-cards", { windowId, focused: true, cards: [
    { kind: "plan", id: review.id, sessionId: "sdk:Steve", focused: false },
    { kind: "stuck", id: "sdk:Steve", sessionId: "sdk:Steve", focused: true, actions: ["nudge"] },
  ] }, { "x-voice-cards-earliest-at-ms": String(Math.floor(start) + 50), "x-voice-cards-observed-at-ms": String(Math.floor(start) + 250) });
  assert.equal(response.status, 200);
  for (const words of ["Steve, first one A", "Steve, submit", "Steve, nudge"]) {
    await router.accept({ id: words, capturedAt: now + 150, text: words, backend: "fluidaudio", words: [] });
    assert.equal(cards.at(-1)?.detail, "The open card changed. Say it again.");
    assert.equal(router.forms.get(review.id), undefined);
    assert.equal(router.pendingVoiceActions.length, 0);
  }
});

test("clearing voice actions during a claimed inbox action leaves the cleared card retired", async t => {
  const windowId = "cleared-inbox";
  const router = registry.voiceRouter!;
  t.after(router.openCards.connect(windowId));
  await put("/api/voice/open-cards", { windowId, focused: true, cards: [
    { kind: "stuck", id: "sdk:Steve", sessionId: "sdk:Steve", focused: true, actions: ["nudge"] },
  ] });
  let requestId = "";
  t.after(registry.subscribe(event => {
    if (event.type !== "voice_inbox_action") return;
    assert.ok(router.claimInbox(event.requestId));
    requestId = event.requestId;
    router.clearActionsAndHistory();
  }));
  await say("Steve, nudge", "clear-before-receipt");
  assert.equal(await router.sendNow("clear-before-receipt"), false);
  assert.ok(requestId);
  const before = cards.length;
  assert.equal((await post(`/api/voice/inbox-actions/${requestId}/complete`, { invoked: true })).status, 409);
  assert.equal(cards.length, before);
  assert.deepEqual(cards.filter(c => c.id === "clear-before-receipt").map(c => c.state), ["pending"]);
});

test("Mark read uses the open report's task across sessions and only the current author with the inbox closed", async t => {
  mockCaptureClock(t);
  const current = registry.getSession("sdk:Bill")!;
  const old = { ...current, id: "sdk:prior", task: mkTaskSummary({ id: "Bill" }) };
  const prior = await reports.post(old, { title: "First session", body: "Previous results" });
  const latest = await reports.post(current, { title: "Next session", body: "Current results" });
  const foreign = await reports.post({ ...old, task: mkTaskSummary({ id: "Will" }) }, { title: "Another task", body: "Separate results" });
  const router = registry.voiceRouter!;
  const windowId = "continued-task";
  t.after(router.openCards.connect(windowId));
  const selected: string[] = [];
  t.after(registry.subscribe(event => {
    if (event.type !== "voice_inbox_action") return;
    selected.push(event.cardId);
    assert.ok(router.claimInbox(event.requestId));
    assert.ok(router.completeInbox(event.requestId, true));
  }));
  const show = (id: string | null) => put("/api/voice/open-cards", { windowId, focused: true, cards: id ? [
    { kind: "report", id, agentKey: "task:Bill", sessionId: old.id, focused: true, actions: ["mark-read"] },
  ] : [] });
  await show(prior.id);
  await say("Bill, mark read");
  t.mock.timers.tick(1000);
  assert.deepEqual(selected, [prior.id]);
  assert.equal(reports.get(latest.id)?.readAt, null);
  await show(foreign.id);
  await say("Bill, mark read");
  assert.equal(cards.at(-1)?.detail, "Open the report first.");
  await show(null);
  await say("Bill, mark read", "closed-after-resume");
  assert.equal((await act("closed-after-resume", "send-now")).status, 200);
  assert.equal(reports.get(latest.id)?.readBy, "mark-read");
  assert.equal(reports.get(foreign.id)?.readAt, null);
});

test("an accepted inbox claim whose dashboard never confirms invocation expires and refuses a late success", async t => {
  mockCaptureClock(t);
  const windowId = "unresponsive-dashboard";
  const router = registry.voiceRouter!;
  t.after(router.openCards.connect(windowId));
  let requestId = "";
  t.after(registry.subscribe(event => { if (event.type === "voice_inbox_action") requestId = event.requestId; }));
  await put("/api/voice/open-cards", { windowId, focused: true, cards: [
    { kind: "stuck", id: "sdk:Steve", sessionId: "sdk:Steve", focused: true, actions: ["nudge"] },
  ] });
  await say("Steve, nudge");
  t.mock.timers.tick(1000);
  assert.ok(requestId);
  t.mock.timers.tick(4000);
  const path = `/api/voice/inbox-actions/${requestId}`;
  assert.equal((await post(path + "/claim")).status, 200);
  t.mock.timers.tick(4999);
  assert.equal((await post(path + "/claim")).status, 409);
  assert.equal(cards.at(-1)?.state, "pending");
  t.mock.timers.tick(1);
  assert.equal((await post(path + "/complete", { invoked: true })).status, 409);
  assert.equal(cards.at(-1)?.state, "failed");
  assert.equal(cards.at(-1)?.detail, "The dashboard did not confirm the inbox action.");
});

test("with the Cancel window Off, a reply-box send in a separated capture waits for a Cancel spoken after it", async t => {
  mockCaptureClock(t);
  const windowId = "separated-reply";
  const router = registry.voiceRouter!;
  t.after(router.openCards.connect(windowId));
  const claims: Array<[string, string, string]> = [];
  t.after(registry.subscribe(event => {
    if (event.type !== "voice_inbox_action") return;
    claims.push([event.cardId, event.action, event.text]);
    assert.ok(router.claimInbox(event.requestId));
    assert.ok(router.completeInbox(event.requestId, true));
  }));
  await put("/api/voice/config", { cancelWindow: { enabled: false } });
  await put("/api/voice/open-cards", { windowId, focused: true,
    cards: [{ kind: "report", id: "report", sessionId: "sdk:Steve", focused: true, actions: ["open-report", "reply"] }] });
  const speak = async (words: string) => {
    await say(words);
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    return claims.splice(0);
  };
  // The reply was transcribed with its Cancel, so it never reaches the agent.
  assert.deepEqual(await speak("reply, publish as scout, bagel, cancel"), []);
  // Without a Cancel, the held reply goes out once the capture has routed.
  assert.deepEqual(await speak("reply, publish as scout, bagel, Will, check the build"), [["report", "reply", "publish as scout"]]);
});
