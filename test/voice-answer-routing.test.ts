import assert from "node:assert/strict";
import test from "node:test";
import { act, applyFeatureFlagIntent, cards, model, queued, registry, say, reviews, roster, voiceStateStore } from "./helpers/voice-http.ts";
import { VOICE_CARD_FILL_FLAG } from "../src/shared/voice.ts";
import { optionLetter } from "../src/shared/voice-answers.ts";
import { answers, mockCaptureClock, put, question, show } from "./helpers/voice-question.ts";

test("only an addressed open card, reply, or explicit answer can fill a question", async t => {
  const q = question();
  await say("Steve, check the build", "message");
  assert.deepEqual(answers(), []);
  await act("message", "send-now");
  assert.deepEqual(queued("Steve"), ["check the build"]);
  await show([q.id]);
  for (const text of ["Postgres", "option B", "Will, option B"]) {
    await say(text);
    assert.deepEqual(answers(), []);
  }
  for (const text of ["Steve, answer: Postgres", "reply, second", "Steve, option two", "Steve, go with your recommendation"]) {
    await say(text);
    assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["postgres"]);
    await say("cancel");
  }
  await show([]);
  await say("Steve, answer: Postgres");
  assert.equal(answers()[0]?.reviewId, q.id);
  await say("cancel");
  await say("Steve, answer: something else");
  assert.deepEqual(answers(), []);
  assert.equal(cards.at(-1)?.reason, "question-notice");
  assert.equal(cards.at(-1)?.deadline, null);
  await show([q.id]);
  const ask = t.mock.method(model, "decide", () => ({ rung: "none", detail: "", answers: [{ choice: "postgres", confidence: 1 }] }));
  await say("reply, the one that already runs");
  assert.equal(ask.mock.calls[0]?.arguments[0]?.[0]?.kind, "option");
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["postgres"]);
});

test("multiple questions require a focus or an explicit pick, bare answer opens the chosen review", async () => {
  const first = question();
  const second = question("Which cache?");
  await show([first.id, second.id], second.id);
  await say("Steve, answer: SQLite");
  assert.equal(answers()[0]?.reviewId, second.id);
  await say("cancel");
  await show([]);
  await say("Steve, answer: Postgres", "pick");
  assert.deepEqual(answers(), []);
  assert.deepEqual(cards.at(-1)?.candidates.map(c => [c.kind, c.id]), [["question", first.id], ["question", second.id]]);
  await say("the second");
  await registry.voiceRouter!.resolution("pick");
  assert.equal(answers()[0]?.reviewId, second.id);
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["postgres"]);
  await say("cancel");
  await say("Steve, option A", "drop-pick");
  await say("cancel");
  assert.equal((await act("drop-pick", "pick", { id: first.id })).status, 409);
  const opened: string[] = [];
  const unsub = registry.subscribe(e => { if (e.type === "voice_open_question") opened.push(e.reviewId); });
  try {
    const registered = await put("/api/voice/open-cards", { windowId: "voice-question-test", focused: true, cards: [
      { kind: "report", id: "open-report", sessionId: "sdk:Steve", focused: true, actions: ["reply"] },
    ] });
    assert.equal(registered.status, 200);
    await say("Steve, answer", "open");
    assert.deepEqual(cards.at(-1)?.candidates.map(c => c.id), [first.id, second.id]);
    await act("open", "pick", { id: second.id });
    assert.deepEqual(opened, [second.id]);
    assert.deepEqual(answers(), []);
    reviews.resolve(second.id, "dismiss", null);
    await say("Steve, answer", "one");
    assert.deepEqual(cards.at(-1)?.candidates.map(c => c.id), [first.id]);
    reviews.resolve(first.id, "dismiss", null);
    await say("first one");
    assert.match(cards.at(-1)!.detail!, /already settled/);
    await say("Steve, answer");
    assert.equal(cards.at(-1)?.detail, "Steve has no open questions");
    await say("Steve, option B");
    assert.equal(cards.at(-1)?.detail, "Steve has no open questions");
  } finally { unsub(); }
});

test("answer and companion share a cancel slot, correction keeps its place even under another agent's message", async () => {
  const q = question();
  await say("Steve, option B", "answer");
  assert.equal(registry.voiceRouter!.pendingVoiceActions.length, 1);
  await say("Will, check it", "newer");
  await say("no, A");
  assert.equal(answers()[0]?.text, "SQLite");
  await say("cancel");
  assert.equal(cards.at(-1)?.id, "newer");
  await say("cancel");
  assert.deepEqual(answers(), []);
  assert.equal((await act("answer", "send-now")).status, 409);
  await say("Will, keep this", "older");
  await say("Steve, option A");
  await say("cancel");
  await act("older", "send-now");
  assert.deepEqual(queued("Will"), ["keep this"]);
  assert.equal(registry.getReview(q.id)?.status, "pending");
  await say("Steve, option B", "keep-answer");
  await say("Will, drop this");
  await say("cancel");
  await act("keep-answer", "send-now?source=card");
  assert.equal(registry.getReview(q.id)?.status, "answered");
});

test("a named answer captured before its question settles cannot target the remaining question", async t => {
  mockCaptureClock(t);
  const first = question();
  const remaining = question("Which cache?");
  await show([first.id, remaining.id], first.id);
  t.mock.timers.tick(10);
  const capturedAt = Date.now();
  t.mock.timers.tick(10);
  reviews.resolve(first.id, "dismiss", null);
  const router = registry.voiceRouter!;
  await router.accept({ id: "delayed-name", capturedAt, text: "Steve, option B", backend: "fluidaudio", words: [] });
  assert.deepEqual(answers(), []);
  const picker = router.activeCards().find(card => card.id === "delayed-name");
  assert.deepEqual(picker?.candidates.map(candidate => candidate.id), [remaining.id]);
  assert.equal(picker?.deadline, null);
  t.mock.timers.tick(2000);
  assert.equal(registry.getReview(remaining.id)?.status, "pending");
  assert.deepEqual(queued("Steve"), []);
  assert.equal((await act("delayed-name", "pick", { id: remaining.id })).status, 200);
  await router.resolution("delayed-name");
  assert.equal(answers()[0]?.reviewId, remaining.id);
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["postgres"]);
  await say("cancel");
  await show([]);
  await say("Steve, option A");
  assert.equal(answers()[0]?.reviewId, remaining.id);
});

test("an explicit answer after a wall-clock rollback only targets questions already open at capture", async t => {
  const now = Date.now();
  let elapsed = performance.now();
  t.mock.method(performance, "now", () => elapsed);
  t.mock.timers.enable({ apis: ["Date"], now });
  const first = question("Which database?");
  await say("Steve, option A", "before-rollback");
  await say("cancel");
  assert.equal(registry.getReview(first.id)?.status, "pending");
  elapsed += 50;
  t.mock.timers.setTime(now - 60_000);
  const capturedAt = Date.now();
  elapsed += 20;
  t.mock.timers.tick(20);
  const later = question("Which cache?");

  await registry.voiceRouter!.accept({ id: "after-rollback", text: "Steve, option B", capturedAt, backend: "fluidaudio", words: [] });
  assert.equal(answers()[0]?.reviewId, first.id);
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["postgres"]);
  assert.equal(cards.at(-1)?.reason, "voice-answer");
  assert.equal((await act("after-rollback", "send-now?source=card")).status, 200);
  assert.equal(registry.getReview(first.id)?.status, "answered");
  assert.equal(registry.getReview(later.id)?.status, "pending");
  assert.deepEqual(queued("Steve"), []);
});

test("a question that settles during transcription after a rollback cannot redirect the answer", async t => {
  const now = Date.now();
  let elapsed = performance.now();
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(voiceStateStore, "hostNowUs", () => Math.round(elapsed * 1000));
  t.mock.timers.enable({ apis: ["Date"], now });
  const first = question();
  const remaining = question("Which cache?");
  elapsed += 50;
  t.mock.timers.setTime(now - 60_000);
  const capturedAt = Date.now();
  const startHostUs = voiceStateStore.hostNowUs();
  elapsed += 20;
  t.mock.timers.setTime(now - 120_000);
  reviews.resolve(first.id, "dismiss", null);
  await registry.voiceRouter!.accept({ id: "settled-after-rollback", text: "Steve, option B", capturedAt, backend: "fluidaudio", words: [] }, { startHostUs });
  assert.deepEqual(answers(), []);
  assert.deepEqual(cards.at(-1)?.candidates.map(c => c.id), [remaining.id]);
  assert.equal(cards.at(-1)?.deadline, null);
});

test("a reminder that wakes during transcription requires a fresh answer", async t => {
  mockCaptureClock(t);
  const title = "Which deployment?";
  const q = reviews.create("sdk:Steve", "input", title, title, [{ id: "deploy", question: title,
    options: [{ id: "old", label: "Existing" }, { id: "new", label: "New" }] }], { snoozable: true });
  reviews.snooze(q.id, 60_000);
  t.mock.timers.tick(10);
  const capturedAt = Date.now();
  t.mock.timers.tick(10);
  assert.equal(reviews.wake(q.id)?.status, "pending");
  const router = registry.voiceRouter!;
  for (const time of [capturedAt, Date.now()]) {
    await router.accept({ id: "snoozed-" + time, capturedAt: time, text: "Steve, option B", backend: "fluidaudio", words: [] });
    assert.deepEqual(answers(), []);
    assert.equal(cards.at(-1)?.reason, "question-notice");
    assert.equal(cards.at(-1)?.deadline, null);
  }
  t.mock.timers.tick(2000);
  assert.equal(registry.getReview(q.id)?.status, "pending");
  assert.deepEqual(queued("Steve"), []);
  await say("Steve, option B", "awake");
  assert.equal(answers()[0]?.reviewId, q.id);
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["new"]);
});

test("speech captured before the card opened and ordinary instructions about answering stay messages", async t => {
  const now = mockCaptureClock(t);
  const q = question();
  await say("Steve, answer the email");
  assert.deepEqual(answers(), []);
  t.mock.timers.tick(100);
  await show([q.id]);
  await registry.voiceRouter!.accept({ text: "Steve, use Postgres", capturedAt: now, backend: "fluidaudio", id: "delayed", words: [] });
  assert.deepEqual(answers(), []);
  assert.equal(cards.at(-1)?.parts[0]?.text, "use Postgres");
});

test("a closed free-text question accepts an explicit answer through its countdown companion", async () => {
  const q = reviews.create("sdk:Steve", "input", "Which database?", "Which database?");
  await say("Steve, answer: Postgres", "closed-text");
  assert.equal(answers()[0]?.reviewId, q.id);
  assert.equal(answers()[0]?.text, "Postgres");
  assert.equal(cards.at(-1)?.reason, "voice-answer");
  assert.equal(registry.getReview(q.id)?.status, "pending");
  assert.equal((await act("closed-text", "send-now?source=card")).status, 200);
  assert.equal(registry.getReview(q.id)?.response, "Postgres");
  assert.deepEqual(queued("Steve"), []);
});

test("named dictation works without transcript punctuation and keeps ordinary instructions as messages", async () => {
  const q = reviews.create("sdk:Steve", "input", "Which database?", "Which database?");
  await say("Steve answer the email", "email");
  assert.deepEqual(answers(), []);
  assert.equal((await act("email", "send-now")).status, 200);
  assert.deepEqual(queued("Steve"), ["answer the email"]);

  await say("Steve my answer is Postgres", "spoken-prefix");
  assert.equal(answers()[0]?.reviewId, q.id);
  assert.equal(answers()[0]?.text, "Postgres");
  assert.equal((await act("spoken-prefix", "send-now?source=card")).status, 200);
  assert.equal(registry.getReview(q.id)?.response, "Postgres");
  assert.deepEqual(queued("Steve"), ["answer the email"]);
});

test("explicit answers without an eligible question show a notice and cannot send a message", async () => {
  question("Will's question", "sdk:Will");
  for (const phrase of ["answer: Postgres", "my answer is Postgres", "option B", "go with your recommendation"]) {
    await say("Steve, " + phrase, "no-question-" + phrase.length);
    assert.equal(cards.at(-1)?.reason, "question-notice");
    assert.equal(cards.at(-1)?.detail, "Steve has no open questions");
    assert.equal((await act(cards.at(-1)!.id, "send-now")).status, 409);
  }
  assert.deepEqual(answers(), []);
  assert.deepEqual(queued("Steve"), []);
});

test("a missing option on a closed question cannot send a message at the deadline", async t => {
  mockCaptureClock(t);
  const q = reviews.create("sdk:Steve", "input", "Which cache?", "Which cache?", [
    { id: "q", question: "Which cache?", options: [{ id: "sqlite", label: "SQLite" }] },
  ]);
  for (const argument of ["zero", "0", "B"]) {
    await say("Steve, option " + argument, "missing-" + argument);
    assert.equal(cards.at(-1)?.detail, "No matching option.");
    assert.equal((await act("missing-" + argument, "send-now")).status, 409);
  }
  t.mock.timers.tick(1001);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(queued("Steve"), []);
  assert.equal(registry.getReview(q.id)?.status, "pending");
  assert.deepEqual(answers(), []);
  assert.equal(cards.at(-1)?.detail, "No matching option.");
});

for (const [command, phrases] of [
  ["option B", ["Steve, option B", "Steve, option zero", "Steve, option 0", "reply, option B", "reply, second"]],
  ["go with your recommendation", ["Steve, go with your recommendation", "reply, go with your recommendation"]],
] as const) {
  test(`an unavailable “${command}” cannot submit Other on an open question`, async t => {
    mockCaptureClock(t);
    const q = reviews.create("sdk:Steve", "input", "Which cache?", "Which cache?", [
      { id: "q", question: "Which cache?", allowOther: true, options: [{ id: "sqlite", label: "SQLite" }] },
    ]);
    await show([q.id]);
    const matcher = t.mock.method(model, "decide");
    for (const phrase of phrases) {
      await say(phrase);
      assert.deepEqual(answers(), [], phrase);
      assert.equal(cards.at(-1)?.detail, "No matching option.");
      assert.equal(cards.at(-1)?.deadline, null);
    }
    assert.equal(matcher.mock.callCount(), 0);
    t.mock.timers.tick(1001);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(registry.getReview(q.id)?.status, "pending");
    assert.deepEqual(queued("Steve"), []);

    await say("reply, wait for benchmarks");
    assert.deepEqual(answers()[0]?.selections, [{ decisionId: "q", selected: [], other: "wait for benchmarks" }]);
  });
}

test("two recommended options leave an open question pending without starting a countdown", async t => {
  mockCaptureClock(t);
  const title = "Which database?";
  const q = reviews.create("sdk:Steve", "input", title, title, [{
    id: "q", question: title, allowOther: true, options: [
      { id: "sqlite", label: "SQLite", recommended: true },
      { id: "postgres", label: "Postgres", recommended: true },
    ],
  }]);
  await show([q.id]);
  await say("Steve, go with your recommendation");
  assert.deepEqual(answers(), []);
  assert.equal(cards.at(-1)?.detail, "No matching option.");
  assert.equal(cards.at(-1)?.deadline, null);

  t.mock.timers.tick(1001);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(registry.getReview(q.id)?.status, "pending");
});

test("a choice command picked for a free-text question cannot become dictation", async () => {
  const free = reviews.create("sdk:Steve", "input", "What next?", "What next?");
  await say("Steve, option B");
  assert.equal(cards.at(-1)?.detail, "No matching option.");
  question();
  await say("Steve, go with your recommendation", "pick-free");
  await act("pick-free", "pick", { id: free.id });
  assert.equal(cards.at(-1)?.detail, "No matching option.");
  assert.deepEqual(answers(), []);
  await show([free.id]);
  await say("Steve, answer: option B");
  assert.equal(answers()[0]?.text, "option B");
});

test("option letters continue from Z to AA and AB", () => {
  assert.deepEqual([25, 26, 27].map(optionLetter), ["Z", "AA", "AB"]);
});

test("a blurred dashboard loses the reply target and its background reports cannot reclaim it", async t => {
  const first = question("Which database?");
  const second = question("Which cache?");
  const windows = registry.voiceRouter!.openCards;
  t.after(windows.connect("first"));
  t.after(windows.connect("second"));
  async function report(windowId: string, id: string, focused: boolean) {
    const response = await put("/api/voice/open-cards", { windowId, focused, cards: [{ kind: "question", id, focused: true }] });
    assert.equal(response.status, 200);
  }

  await report("first", first.id, true);
  await say("reply, option A");
  assert.deepEqual(answers().map(a => a.reviewId), [first.id]);
  await say("cancel");

  await report("first", first.id, false);
  await say("reply, option B");
  assert.deepEqual(answers(), []);
  assert.equal(registry.getReview(first.id)?.status, "pending");

  await report("second", second.id, true);
  await report("first", first.id, false);
  await say("reply, option B", "focused-reply");
  assert.deepEqual(answers().map(a => a.reviewId), [second.id]);
  assert.equal((await act("focused-reply", "send-now?windowId=second")).status, 200);
  assert.equal(registry.getReview(second.id)?.status, "answered");
  assert.equal(registry.getReview(first.id)?.status, "pending");
});

test("ordinary addressed speech bypasses answer matching and delivers a message while the question stays open", async t => {
  mockCaptureClock(t);
  const q = question();
  await show([q.id]);
  const matcher = t.mock.method(model, "decide");
  await say("Steve, check the build", "ordinary-message");
  assert.equal(matcher.mock.callCount(), 0);
  assert.deepEqual(answers(), []);
  t.mock.timers.tick(1001);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(queued("Steve"), ["check the build"]);
  assert.equal(registry.getReview(q.id)?.status, "pending");
});

test("a closed question picker applies the chosen question's dictation rule", async () => {
  const choices = question();
  const free = reviews.create("sdk:Steve", "input", "What next?", "What next?");
  for (const [index, review] of [choices, free].entries()) {
    const id = "pick-text-" + index;
    await say("Steve, answer: something else", id);
    assert.equal((await act(id, "pick", { id: review.id })).status, 200);
    if (review === choices) {
      assert.equal(cards.at(-1)?.detail, "No matching option.");
      assert.deepEqual(answers(), []);
      assert.equal((await act(id, "send-now")).status, 409);
      assert.equal(registry.getReview(choices.id)?.status, "pending");
    } else {
      assert.equal(answers()[0]?.reviewId, free.id);
      assert.equal((await act(id, "send-now?source=card")).status, 200);
      assert.equal(registry.getReview(free.id)?.response, "something else");
    }
  }
});

test("the inline footer takes over the same countdown and retires stale companion submits", async () => {
  const q = question();
  const router = registry.voiceRouter!;
  await say("Steve, option A", "companion");
  const [answer] = answers();
  const visible = () => router.activeCards().some(card => card.id === "companion");
  assert.equal(visible(), true);
  for (const ids of [[q.id], [], [q.id]]) {
    await show(ids);
    assert.equal(visible(), !ids.length);
    assert.deepEqual(answers(), [{ ...answer, footerWindowId: ids.length ? "voice-question-test" : undefined }]);
    assert.equal(router.pendingVoiceActions.length, 1);
  }
  // The newer focused dashboard needs the companion even if the first one has not reported blur yet.
  router.openCards.connect("other-dashboard");
  await put("/api/voice/open-cards", { windowId: "other-dashboard", focused: true, cards: [] });
  assert.equal(visible(), true);
  await show([q.id]);
  assert.equal(visible(), false);
  assert.equal((await act("companion", "send-now?source=card")).status, 409);
  assert.equal(registry.getReview(q.id)?.status, "pending");
  assert.equal((await act("companion", "cancel")).status, 200);
  assert.deepEqual(answers(), []);
  await show([q.id]);
  await say("Steve, option A", "settled");
  reviews.resolve(q.id, "dismiss", null);
  await show([]);
  assert.equal(router.activeCards().some(card => card.id === "settled"), false);
});

test("a background or disconnected question keeps its countdown on the companion", async t => {
  mockCaptureClock(t);
  const q = question();
  const router = registry.voiceRouter!;
  const windowId = "question-dashboard";
  const disconnect = router.openCards.connect(windowId);
  const report = (focused: boolean) => put("/api/voice/open-cards", { windowId, focused,
    cards: [{ kind: "question", id: q.id, focused: true }] });
  assert.equal((await report(false)).status, 200);
  await say("Steve, answer: Postgres", "background-answer");
  const [answer] = answers();
  assert.equal(answer?.reviewId, q.id);
  const companion = () => router.activeCards().find(card => card.id === answer.id);
  assert.equal(companion()?.deadline, answer.deadline);

  t.mock.timers.tick(200);
  assert.equal((await report(true)).status, 200);
  assert.equal(companion(), undefined);
  disconnect();
  assert.equal(companion()?.deadline, answer.deadline);
  t.after(router.openCards.connect(windowId));
  assert.equal(companion(), undefined);
  assert.equal((await report(false)).status, 200);
  assert.equal(companion()?.deadline, answer.deadline);
  assert.deepEqual(answers(), [answer]);
  assert.equal(router.pendingVoiceActions.length, 1);
  assert.equal((await act(answer.id, "cancel")).status, 200);
  t.mock.timers.tick(1001);
  assert.equal(registry.getReview(q.id)?.status, "pending");
  assert.deepEqual(answers(), []);
});

test("delayed focus and blur reports cannot steal or clear the newer dashboard's reply target", async t => {
  // Dashboards report epoch microseconds. With negative clock skew, near-zero stamps
  // for both streams would be clamped to the same lower bound, losing their order.
  const focusEpochUs = mockCaptureClock(t, -5) * 1000;
  const first = question();
  const second = question("Which cache?");
  const windows = registry.voiceRouter!.openCards;
  t.after(windows.connect("first"));
  t.after(windows.connect("second"));
  t.mock.timers.tick(1); // Both focus transitions precede their first HTTP report.
  const report = async (windowId: string, id: string, focused: boolean, offsetUs: number) => {
    assert.equal((await put("/api/voice/open-cards", { windowId, focused, cards: [{ kind: "question", id, focused: true }] },
      { "x-voice-focus-at-us": String(focusEpochUs + offsetUs) })).status, 200);
    // The reply is captured after this observation, regardless of host clock precision.
    t.mock.timers.tick(10);
  };
  await report("second", second.id, true, 30);
  await report("first", first.id, true, 10);
  await say("reply, option B");
  assert.deepEqual(answers().map(a => a.reviewId), [second.id]);
  await say("cancel");
  await report("first", first.id, false, 20);
  await say("reply, option B");
  assert.deepEqual(answers().map(a => a.reviewId), [second.id]);
  await say("cancel");
  await report("first", first.id, true, 40);
  await report("first", first.id, false, 20);
  await say("reply, option A");
  assert.deepEqual(answers().map(a => a.reviewId), [first.id]);
  await say("cancel");
  await report("second", second.id, true, 40);
  await say("reply, option B");
  assert.deepEqual(answers(), []);
  await report("first", first.id, false, 41);
  await say("reply, option B");
  assert.deepEqual(answers().map(a => a.reviewId), [second.id]);
});

test("an option mentioned in a sentence is a message, while an unavailable selector is a command", async () => {
  const q = question();
  for (const open of [false, true]) {
    await show(open ? [q.id] : []);
    const id = "sentence-" + open;
    await say("Steve, option B looks risky", id);
    assert.deepEqual(answers(), []);
    assert.equal((await act(id, "send-now")).status, 200);
    await say("Steve, option pricing", "pricing-" + open);
    assert.equal((await act("pricing-" + open, "send-now")).status, 200);
    await say("Steve, option 99");
    assert.equal(cards.at(-1)?.detail, "No matching option.");
    assert.deepEqual(answers(), []);
  }
  assert.deepEqual(queued("Steve"), ["option B looks risky", "option pricing", "option B looks risky", "option pricing"]);
  assert.equal(registry.getReview(q.id)?.status, "pending");
});

test("bare numeric answers prefer an exact label and explicit option numbers are positional", async () => {
  const q = reviews.create("sdk:Steve", "input", "How many?", "How many?", [
    { id: "count", question: "How many?", options: [{ id: "two", label: "2" }, { id: "four", label: "4" }] },
  ]);
  await say("Steve, answer: 2");
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["two"]);
  await say("cancel");
  await say("Steve, option 2", "position");
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["four"]);
  assert.equal((await act("position", "send-now?source=card")).status, 200);
  assert.deepEqual(registry.getReview(q.id)?.selections?.[0]?.selected, ["four"]);
});

test("multi-letter option commands use the displayed letters and never become messages or Other", async () => {
  const title = "Which choice?";
  const q = reviews.create("sdk:Steve", "input", title, title, [{ id: "q", question: title, allowOther: true,
    options: Array.from({ length: 53 }, (_, i) => ({ id: String(i + 1), label: "Choice " + (i + 1) })) }]);
  for (const label of ["BA", "ba", "b a"]) {
    await say("Steve, option " + label);
    assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["53"]);
    await say("cancel");
  }
  for (const open of [false, true]) {
    await show(open ? [q.id] : []);
    for (const label of ["BB", "ZZ", "AAA"]) {
      await say("Steve, option " + label);
      assert.equal(cards.at(-1)?.detail, "No matching option.", label);
      assert.deepEqual(answers(), []);
      assert.equal(registry.voiceRouter!.pendingVoiceActions.length, 0);
    }
  }
  assert.deepEqual(queued("Steve"), []);
  assert.equal(registry.getReview(q.id)?.status, "pending");
});

test("opening a question after speaking cannot authorize Other when the operator chooses it in the picker", async t => {
  const now = Date.now();
  const connected = performance.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  t.mock.method(performance, "now", () => connected + (Date.now() - now));
  const q = question();
  const second = question("Which cache?");
  await say("Steve, answer: a different database", "closed-picker");
  assert.deepEqual(cards.at(-1)?.candidates.map(c => c.id), [q.id, second.id]);
  t.mock.timers.tick(100);
  await show([q.id]);
  t.mock.timers.tick(100);
  assert.equal((await act("closed-picker", "pick", { id: q.id })).status, 200);
  await registry.voiceRouter!.resolution("closed-picker");
  assert.equal(cards.at(-1)?.detail, "No matching option.");
  assert.deepEqual(answers(), []);
  assert.equal(registry.voiceRouter!.pendingVoiceActions.length, 0);
  assert.equal(registry.getReview(q.id)?.status, "pending");
});

test("a matcher failure leaves Other untouched and the question available to retry", async t => {
  mockCaptureClock(t);
  const q = question();
  await show([q.id]);
  const matcher = t.mock.method(model, "decide", () => { throw new Error("provider failed"); });
  for (const attempt of ["exception", "exhausted ladder"]) {
    if (attempt === "exhausted ladder") matcher.mock.mockImplementation(() =>
      ({ rung: "none" as const, answers: [{ choice: null, confidence: 0 }], detail: "job on claude timed out", failed: true }));
    await say("reply, the one that already runs");
    assert.match(cards.at(-1)?.detail ?? "", /try again/i);
    assert.deepEqual(answers(), []);
    assert.equal(registry.voiceRouter!.pendingVoiceActions.length, 0);
    t.mock.timers.tick(1001);
    assert.equal(registry.getReview(q.id)?.status, "pending");
  }
  await say("reply, Postgres");
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["postgres"]);
});

test("a standalone pick survives a missing dashboard and can open its question on a blurred dashboard", async t => {
  const q = question();
  const opened: string[][] = [];
  t.after(registry.subscribe(e => { if (e.type === "voice_open_question") opened.push([e.windowId, e.reviewId]); }));
  await say("Steve, answer", "choose");
  assert.equal((await act("choose", "pick", { id: q.id })).status, 200);
  assert.match(cards.at(-1)?.detail ?? "", /Focus a dashboard/);
  assert.deepEqual(registry.voiceRouter!.activeCards().find(c => c.id === "choose")?.candidates.map(c => c.id), [q.id]);
  t.after(registry.voiceRouter!.openCards.connect("dashboard"));
  await put("/api/voice/open-cards", { windowId: "dashboard", focused: false, cards: [] });
  assert.equal((await act("choose", "pick", { id: q.id })).status, 200);
  assert.deepEqual(opened, [["dashboard", q.id]]);
  assert.deepEqual(answers(), []);
});

test("a bare question pick survives a dashboard withdrawal during its live check", async t => {
  const q = question();
  await show([]);
  await say("Steve, answer", "pick-before-withdraw");
  const opened: string[] = [];
  const publish = registry.emitQuestionEvent.bind(registry);
  t.mock.method(registry, "emitQuestionEvent", (event: Parameters<typeof publish>[0]) => {
    if (event.type === "voice_confirm_focus") {
      void put("/api/voice/open-cards?withdraw=1", { windowId: event.windowId, focused: false, cards: [] },
        { "x-voice-confirm-focus": String(event.sequence) });
    } else {
      if (event.type === "voice_open_question") opened.push(event.reviewId);
      publish(event);
    }
  });
  await act("pick-before-withdraw", "pick", { id: q.id });
  assert.deepEqual(opened, []);
  assert.deepEqual(registry.voiceRouter!.activeCards().find(c => c.id === "pick-before-withdraw")?.candidates.map(c => c.id), [q.id]);
  assert.match(cards.at(-1)?.detail ?? "", /Focus a dashboard/);
});

test("a confirmed foreground reply fences a suspended background window before the full timeout", async t => {
  const router = registry.voiceRouter!;
  const q = question();
  await show([q.id]);
  const windowId = "background";
  t.after(router.openCards.connect(windowId, true));
  const report = (focused: boolean, sequence?: number) => put("/api/voice/open-cards", {
    windowId, focused, cards: [{ kind: "question", id: q.id, focused }],
  }, sequence ? { "x-voice-confirm-focus": String(sequence) } : {});
  await report(false);
  const requests: number[] = [];
  const publish = registry.emitQuestionEvent.bind(registry);
  t.mock.method(registry, "emitQuestionEvent", (event: Parameters<typeof publish>[0]) => {
    if (event.type === "voice_confirm_focus" && event.windowId === windowId) requests.push(event.sequence);
    else publish(event);
  });
  await put("/api/voice/config", { cancelWindow: { enabled: true, seconds: 30 } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reply = router.accept({ id: "responsive", capturedAt: Date.now(), text: "reply, option B", backend: "fluidaudio", words: [] });
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(500);
  assert.equal(await Promise.race([reply, new Promise<void>(resolve => setImmediate(resolve))]), true);
  assert.equal(answers()[0]?.footerWindowId, "voice-question-test");
  assert.equal(requests.length, 2);
  await report(true, requests[0]);
  assert.equal(answers()[0]?.footerWindowId, "voice-question-test");
  await report(true, requests[1]);
  assert.equal(answers()[0]?.footerWindowId, windowId);
});

test("an unnamed reply asks the sole live dashboard after a missed confirmation suspended it", async t => {
  mockCaptureClock(t);
  const router = registry.voiceRouter!;
  const q = question();
  const windowId = "suspended-under-load";
  t.after(router.openCards.connect(windowId, true));
  const observed = String(Math.floor(performance.now()));
  assert.equal((await put("/api/voice/open-cards", { windowId, focused: true, cards: [{ kind: "question", id: q.id, focused: true }] },
    { "x-voice-focus-at-us": "100", "x-voice-report-revision": "1", "x-voice-observation-id": "1",
      "x-voice-cards-observed-at-ms": observed, "x-voice-cards-earliest-at-ms": observed })).status, 200);
  t.mock.timers.tick(50);
  // A companion check for another card outlasts its deadline on a loaded host. Neither it
  // nor the resume request it sends is answered before the operator speaks.
  const missed: number[] = [];
  assert.equal(await router.openCards.confirmCompanion("another-card", (_, sequence) => missed.push(sequence), new AbortController().signal), true);
  assert.equal(missed.length, 2);
  assert.deepEqual(router.openCards.reportingWindows(), []);
  assert.deepEqual(router.openCards.replyWindows(), [windowId]);
  // The live dashboard answers the reply's newer request, not the resume request it missed.
  await say("reply, option B", "after-suspension");
  assert.deepEqual(answers().map(a => [a.id, a.reviewId, a.footerWindowId]), [["after-suspension", q.id, windowId]]);
  assert.deepEqual(router.openCards.reportingWindows(), [windowId]);
});

test("an unnamed reply asks a suspended focused dashboard while another window still reports", async t => {
  mockCaptureClock(t);
  const router = registry.voiceRouter!;
  const q = question();
  const focused = "suspended-focused";
  const other = "still-reporting";
  t.after(router.openCards.connect(focused, true));
  t.after(router.openCards.connect(other, true));
  const observed = String(Math.floor(performance.now()));
  assert.equal((await put("/api/voice/open-cards", { windowId: focused, focused: true, cards: [{ kind: "question", id: q.id, focused: true }] },
    { "x-voice-focus-at-us": "100", "x-voice-report-revision": "1", "x-voice-observation-id": "1",
      "x-voice-cards-observed-at-ms": observed, "x-voice-cards-earliest-at-ms": observed })).status, 200);
  const background = (sequence?: number) => put("/api/voice/open-cards", { windowId: other, focused: false, cards: [] },
    sequence ? { "x-voice-confirm-focus": String(sequence) } : {});
  assert.equal((await background()).status, 200);
  t.mock.timers.tick(50);
  // The background window answers a companion check; the focused dashboard misses it under load.
  const missed: number[] = [];
  await router.openCards.confirmCompanion("another-card", (windowId, sequence) => {
    if (windowId === other) void background(sequence);
    else missed.push(sequence);
  }, new AbortController().signal);
  assert.equal(missed.length, 2);
  assert.deepEqual(router.openCards.reportingWindows(), [other]);
  assert.deepEqual(router.openCards.replyWindows().sort(), [other, focused].sort());
  await say("reply, option B", "focused-while-suspended");
  assert.deepEqual(answers().map(a => [a.id, a.reviewId, a.footerWindowId]), [["focused-while-suspended", q.id, focused]]);
  assert.deepEqual(router.openCards.reportingWindows().sort(), [other, focused].sort());
});

test("spoken option numbers select their position or give a notice without sending a message", async () => {
  const question = "How many?";
  const q = reviews.create("sdk:Steve", "input", question, question, [{ id: "q", question, allowOther: true,
    options: Array.from({ length: 50 }, (_, i) => ({ id: String(i + 1), label: "Choice " + (i + 1) })) }]);
  for (const [phrase, expected] of [["eleven", "11"], ["seventeenth", "17"], ["twenty one", "21"], ["forty-ninth", "49"], ["fifty", "50"]]) {
    await say("Steve, option " + phrase);
    assert.deepEqual(answers()[0]?.selections?.[0]?.selected, [expected], phrase);
    await say("cancel");
  }
  for (const phrase of ["zeroth", "0th", "fifty first", "ninety-nine", "one hundred and eleven", "one thousand"]) {
    await say("Steve, option " + phrase);
    assert.deepEqual(answers(), []);
    assert.equal(cards.at(-1)?.detail, "No matching option.", phrase);
    assert.equal(registry.voiceRouter!.pendingVoiceActions.length, 0);
  }
  await say("Steve, option eleven seems risky", "message-about-eleven");
  await act("message-about-eleven", "send-now");
  assert.deepEqual(queued("Steve"), ["option eleven seems risky"]);
  assert.equal(registry.getReview(q.id)?.status, "pending");
});

test("only the dashboard currently showing the footer can send its inline answer", async t => {
  const q = question();
  const windows = registry.voiceRouter!.openCards;
  const report = (windowId: string, open: boolean) => put("/api/voice/open-cards", {
    windowId, focused: true, cards: open ? [{ kind: "question", id: q.id, focused: true }] : [],
  });
  t.after(windows.connect("first"));
  t.after(windows.connect("second"));
  await report("first", true);
  await say("Steve, option B", "owned");
  await report("second", false);
  assert.equal((await act("owned", "send-now?windowId=first")).status, 409);
  await report("second", true);
  assert.equal((await act("owned", "send-now?windowId=first")).status, 409);
  assert.equal((await act("owned", "send-now")).status, 409);
  assert.equal((await act("owned", "send-now?source=card")).status, 409);
  assert.equal(registry.getReview(q.id)?.status, "pending");
  assert.equal((await act("owned", "send-now?windowId=second")).status, 200);
  assert.equal(registry.getReview(q.id)?.status, "answered");
});

test("a queued footer submit rechecks both the live window and the exact pending action", async t => {
  const q = question();
  const windowId = "voice-question-test";
  await show([q.id]);
  const publish = registry.emitQuestionEvent.bind(registry);
  let sequence = 0;
  t.mock.method(registry, "emitQuestionEvent", (event: Parameters<typeof publish>[0]) => {
    if (event.type === "voice_confirm_focus") sequence = event.sequence;
    else publish(event);
  });
  const confirm = (focused: boolean) => put("/api/voice/open-cards", {
    windowId, focused, cards: [{ kind: "question", id: q.id, focused: true }],
  }, { "x-voice-confirm-focus": String(sequence) });
  await say("Steve, option B", "inline");
  const submit = () => registry.voiceRouter!.sendNow("inline", { companion: false, windowId });
  const blurred = submit();
  assert.ok(sequence > 0);
  await confirm(false);
  assert.equal(await blurred, false);
  assert.equal(answers()[0]?.id, "inline");
  await confirm(true);
  const delayed = submit();
  await say("no, A", "new-revision");
  await confirm(true);
  assert.equal(await delayed, false);
  assert.equal(answers()[0]?.id, "new-revision");
  assert.equal(registry.getReview(q.id)?.status, "pending");
});

test("a companion submit must hear from every live dashboard before resolving the pending answer", async t => {
  const q = question();
  const router = registry.voiceRouter!;
  await show([]);
  // The second browser already has its stream, but its first report is in flight.
  t.after(router.openCards.connect("other", true));
  t.after(router.openCards.connect("native-notifications"));
  const report = (windowId: string, focused: boolean, open: boolean, seq?: number) => put("/api/voice/open-cards", {
    windowId, focused, cards: open ? [{ kind: "question", id: q.id, focused }] : [],
  }, seq ? { "x-voice-confirm-focus": String(seq) } : {});
  await say("Steve, option B", "companion-click");
  const requests = new Map<string, number>();
  const publish = registry.emitQuestionEvent.bind(registry);
  t.mock.method(registry, "emitQuestionEvent", (event: Parameters<typeof publish>[0]) => {
    if (event.type === "voice_confirm_focus") requests.set(event.windowId, event.sequence);
    else publish(event);
  });
  const submit = () => router.sendNow("companion-click", { companion: true });
  const delayed = submit();
  assert.deepEqual([...requests.keys()].sort(), ["other", "voice-question-test"]);
  await report("voice-question-test", false, false, requests.get("voice-question-test"));
  await report("other", true, true, requests.get("other"));
  assert.equal(await delayed, false);
  assert.equal(answers()[0]?.footerWindowId, "other");
  await report("other", false, false);
  const corrected = submit();
  await say("no, A", "later-choice");
  await report("voice-question-test", false, false, requests.get("voice-question-test"));
  await report("other", false, false, requests.get("other"));
  assert.equal(await corrected, false);
  assert.equal(answers()[0]?.id, "later-choice");
  assert.equal(registry.getReview(q.id)?.status, "pending");
  const fresh = router.sendNow("later-choice", { companion: true });
  await report("voice-question-test", false, false, requests.get("voice-question-test"));
  await report("other", true, false, requests.get("other"));
  assert.equal(await fresh, true);
  assert.equal(registry.getReview(q.id)?.status, "answered");
});

for (const state of ["in the background", "before its first report", "while focused with no cards"] as const) {
test(`a window suspended ${state} releases the companion and must answer a fresh request to reclaim focus`, async t => {
  const q = question();
  const router = registry.voiceRouter!;
  await put("/api/voice/config", { cancelWindow: { enabled: true, seconds: 30 } });
  await show([]);
  const id = "suspended";
  t.after(router.openCards.connect(id, true));
  const report = (focused: boolean, sequence?: number) => put("/api/voice/open-cards", {
    windowId: id, focused, cards: [{ kind: "question", id: q.id, focused }],
  }, sequence ? { "x-voice-confirm-focus": String(sequence) } : {});
  if (state === "in the background") await report(false);
  if (state === "while focused with no cards") await put("/api/voice/open-cards", { windowId: id, focused: true, cards: [] });
  const requested: number[] = [];
  const publish = registry.emitQuestionEvent.bind(registry);
  t.mock.method(registry, "emitQuestionEvent", (event: Parameters<typeof publish>[0]) => {
    if (event.type === "voice_confirm_focus" && event.windowId === id) requested.push(event.sequence);
    else publish(event);
  });
  await say("Steve, option B", "submit-with-background");
  assert.equal((await act("submit-with-background", "send-now?source=card")).status, 200);
  assert.equal(registry.getReview(q.id)?.status, "answered");
  assert.equal(requested.length, 2);
  await report(true, requested[0]);
  assert.equal(router.openCards.footerOwner(q.id), undefined);
  await report(true, requested[1]);
  assert.equal(router.openCards.footerOwner(q.id), id);
});
}

test("a late report from a timed-out request cannot reinstate a closed card on the same focus transition", async t => {
  const q = question();
  const windowId = "late-report";
  t.after(registry.voiceRouter!.openCards.connect(windowId));
  const report = (ids: string[], revision: number) => put("/api/voice/open-cards", {
    windowId, focused: true, cards: ids.map(id => ({ kind: "question", id, focused: true })),
  }, { "x-voice-focus-at-us": "100", "x-voice-report-revision": String(revision) });
  assert.equal((await report([], 2)).status, 200);
  assert.equal((await report([q.id], 1)).status, 200);
  await say("reply, tomorrow");
  assert.deepEqual(answers(), []);
});

test("an unchanged report retry preserves a captured reply but a changed focus rejects it", async t => {
  const now = mockCaptureClock(t);
  const first = question();
  const second = question("Which cache?");
  const router = registry.voiceRouter!;
  const windowId = "retry-focus";
  t.after(router.openCards.connect(windowId));
  const report = (ids: string[], focus: string, revision: number) => put("/api/voice/open-cards", {
    windowId, focused: true, cards: ids.map(id => ({ kind: "question", id, focused: id === focus })),
  }, { "x-voice-focus-at-us": "100", "x-voice-report-revision": String(revision) });
  const reply = (id: string, capturedAt: number) => router.accept({ id, capturedAt, backend: "fluidaudio", text: "reply, option B", words: [] });
  await report([first.id, second.id], second.id, 1);
  t.mock.timers.tick(10);
  await report([first.id, second.id], second.id, 2);
  await report([second.id, first.id], second.id, 3);
  await reply("before-retry", now + 5);
  assert.equal(answers()[0]?.reviewId, second.id);
  await say("cancel");
  t.mock.timers.tick(10);
  await report([second.id, first.id], first.id, 4);
  await reply("before-focus-change", now + 15);
  assert.deepEqual(answers(), []);
});

test("late and concurrent corrections keep the newest captured choice and its countdown", async t => {
  const now = mockCaptureClock(t);
  const q = question();
  const correct = (choice: string, id: string, capturedAt: number) => registry.voiceRouter!.accept({
    id, capturedAt, backend: "fluidaudio", text: "no, " + choice, words: [],
  });
  await say("Steve, option A", "initial");
  t.mock.timers.tick(100);
  await correct("B", "newer", now + 50);
  const staged = answers()[0]!;
  t.mock.timers.tick(100);
  await correct("A", "late", now + 25);
  assert.deepEqual(answers(), [staged]);
  await Promise.all([correct("A", "next", now + 150), correct("B", "last", now + 175)]);
  assert.equal(answers()[0]?.id, "last");
  assert.equal(answers()[0]?.text, "Postgres");
  t.mock.timers.tick(1001);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(registry.getReview(q.id)?.selections, [{ decisionId: "q", selected: ["postgres"], other: null }]);
});

test("a slow match cannot revive a cancelled newer answer or take a different question's slot", async t => {
  const now = mockCaptureClock(t);
  const q = question();
  const other = question("Which cache?", "sdk:Will");
  const router = registry.voiceRouter!;
  let started!: () => void;
  let release!: () => void;
  const matching = new Promise<void>(resolve => { started = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(model, "decide", async () => {
    started();
    await released;
    return { rung: "job", answers: [{ choice: "sqlite", confidence: 1 }], detail: "delayed choice" };
  });
  const slow = say("Steve, answer: the one already running", "slow");
  await matching;
  t.mock.timers.tick(10);
  await say("Will, option A", "will");
  await say("Steve, option B", "newer");
  assert.deepEqual(router.pendingVoiceActions.map(a => a.id), ["will", "newer"]);
  await say("cancel");
  release();
  await slow;
  assert.deepEqual(answers().map(a => a.reviewId), [other.id]);
  assert.deepEqual(router.pendingVoiceActions.map(a => a.id), ["will"]);
  await router.accept({ id: "late-transcript", capturedAt: now + 5, backend: "fluidaudio", text: "Steve, option A", words: [] });
  assert.deepEqual(answers().map(a => a.reviewId), [other.id]);
  t.mock.timers.tick(1001);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(registry.getReview(q.id)?.status, "pending");
  assert.equal(registry.getReview(other.id)?.status, "answered");
});

test("a correction captured before the newest answer settled cannot switch the remaining question", async t => {
  const now = mockCaptureClock(t);
  const first = question();
  const second = question("Which cache?", "sdk:Will");
  await say("Steve, option B", "older-answer");
  const [original] = answers();
  t.mock.timers.tick(100);
  await say("Will, option B", "newer-answer");
  t.mock.timers.tick(100);
  await act("newer-answer", "send-now?source=card");
  assert.equal(registry.getReview(second.id)?.status, "answered");
  const correct = (id: string, capturedAt: number) => registry.voiceRouter!.accept({
    id, text: "no, A", backend: "fluidaudio", capturedAt, words: [],
  });
  await correct("delayed-correction", now + 150);
  assert.deepEqual(answers(), [original]);
  assert.equal(registry.getReview(first.id)?.status, "pending");
  t.mock.timers.tick(50);
  await correct("after-submit", now + 225);
  assert.equal(answers()[0]?.text, "SQLite");
  assert.equal(answers()[0]?.reviewId, first.id);
});

test("choosing an old prefilled picker preserves the newer answer and its deadline", async t => {
  mockCaptureClock(t);
  const first = question();
  const second = question("Which cache?");
  await say("Steve, answer: Postgres", "old-picker");
  // Same millisecond captures still retain their original arrival order.
  await show([first.id]);
  await say("Steve, option A", "newer-choice");
  const [original] = answers();
  t.mock.timers.tick(100);
  assert.equal((await act("old-picker", "pick", { id: first.id })).status, 200);
  await registry.voiceRouter!.resolution("old-picker");
  assert.deepEqual(answers(), [original]);
  t.mock.timers.tick(901);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(registry.getReview(first.id)?.selections?.[0]?.selected, ["sqlite"]);
  assert.equal(registry.getReview(second.id)?.status, "pending");
});

test("a prefilled question pick is acknowledged while its match is pending", async t => {
  const q = question();
  question("Which cache?");
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const matcher = t.mock.method(model, "decide", async () => {
    await waiting;
    return { rung: "job", answers: [{ choice: "postgres", confidence: 1 }], detail: "matched" };
  });
  await say("Steve, answer: the existing service", "picker");
  const pick = act("picker", "pick", { id: q.id });
  try {
    const ack = await Promise.race([pick, new Promise<void>(resolve => setImmediate(resolve))]);
    assert.equal(matcher.mock.callCount(), 1);
    assert.equal(ack?.status, 200);
    assert.deepEqual(answers(), []);
    assert.equal((await act("picker", "pick", { id: q.id })).status, 409);
  } finally {
    release();
    await pick;
    await registry.voiceRouter!.resolution("picker");
  }
  assert.equal(answers()[0]?.reviewId, q.id);
  assert.equal(answers()[0]?.text, "Postgres");
  assert.equal(cards.at(-1)?.reason, "voice-answer");
});

test("speech intersecting the clock uncertainty requests a repeat and never starts a countdown", async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  let monotonic = 100;
  t.mock.method(performance, "now", () => monotonic);
  const q = question();
  const router = registry.voiceRouter!;
  const windowId = "clock-interval";
  t.after(router.openCards.connect(windowId));
  monotonic += 200;
  t.mock.timers.tick(200);
  const report = await put("/api/voice/open-cards", { windowId, focused: true, cards: [{ kind: "question", id: q.id, focused: true }] },
    { "x-voice-cards-earliest-at-ms": "150", "x-voice-cards-observed-at-ms": "250" });
  assert.equal(report.status, 200);
  const reply = (id: string, elapsed: number) => router.accept({ id, capturedAt: now + elapsed, text: "reply, option B", backend: "fluidaudio", words: [] });
  await reply("before-open", 25);
  assert.equal(cards.length, 0);
  await reply("uncertain", 100);
  assert.match(cards.at(-1)?.detail ?? "", /your answer again/);
  assert.deepEqual(answers(), []);
  assert.equal(router.pendingVoiceActions.length, 0);
  await reply("after-open", 175);
  assert.equal(answers()[0]?.text, "Postgres");
});

test("a calibrating focus reserves its reply until confirmed and loses it on cancel or a different focus", async t => {
  const router = registry.voiceRouter!;
  const a = question();
  const b = question("Which cache?");
  const windowId = "provisional-focus";
  t.after(router.openCards.connect(windowId));
  let revision = 0;
  const report = (focus: string, observationId: string, calibrating = false) => put("/api/voice/open-cards", {
    windowId, focused: true, cards: [a, b].map(q => ({ id: q.id, kind: "question", focused: q.id === focus })),
  }, { "x-voice-focus-at-us": "100", "x-voice-report-revision": String(++revision), "x-voice-observation-id": observationId,
    ...(calibrating ? { "x-voice-calibrating": "1" } : { "x-voice-cards-observed-at-ms": "0" }) });
  await report(a.id, "1");
  for (const [i, action] of ["cancel", "focus", "confirm"].entries()) {
    const obs = String(2 + i * 2);
    await report(b.id, obs, true);
    const id = "calibrating-" + action;
    const reply = router.accept({ id, text: "reply, option B", backend: "fluidaudio", capturedAt: Date.now(), words: [] });
    assert.deepEqual(answers(), []);
    assert.ok(router.pendingVoiceActions.some(a => a.id === id));
    if (action === "cancel") await say("cancel");
    if (action === "focus") await report(a.id, String(Number(obs) + 1));
    else await report(b.id, obs);
    await reply;
    if (action === "confirm") assert.equal(answers()[0]?.reviewId, b.id);
    else assert.deepEqual(answers(), []);
    assert.equal(registry.getReview(a.id)?.status, "pending");
  }
});

test("an addressed agent retains its one open target when another agent has focus", async () => {
  const visible = question();
  question("Which cache?");
  const focused = question("Which platform?", "sdk:Will");
  await show([visible.id, focused.id], focused.id);
  await say("Steve, option B");
  assert.equal(answers()[0]?.reviewId, visible.id);
  await say("cancel");
  await say("reply, option A");
  assert.equal(answers()[0]?.reviewId, focused.id);
});

test("only a fresh confirmation from the requested live dashboard can arm a reply", async t => {
  const q = question();
  await show([q.id]);
  const router = registry.voiceRouter!;
  t.after(router.openCards.connect("background"));
  const requests: number[] = [];
  const publish = registry.emitQuestionEvent.bind(registry);
  t.mock.method(registry, "emitQuestionEvent", (event: Parameters<typeof publish>[0]) => {
    if (event.type === "voice_confirm_focus") requests.push(event.sequence);
    else publish(event);
  });
  const reply = (id: string) => router.accept({ id, text: "reply, option B", capturedAt: Date.now(), backend: "fluidaudio", words: [] });
  const report = (windowId: string, sequence: number) => put("/api/voice/open-cards", {
    windowId, focused: windowId !== "background", cards: [{ kind: "question", id: q.id, focused: true }],
  }, { "x-voice-confirm-focus": String(sequence) });
  const cancelled = reply("unconfirmed");
  await say("cancel");
  await cancelled;
  const pending = reply("next-reply");
  assert.equal(requests.length, 2);
  await report("voice-question-test", requests[0]!);
  await report("background", requests[1]!);
  assert.deepEqual(answers(), []);
  assert.equal(registry.getReview(q.id)?.status, "pending");
  await report("voice-question-test", requests[1]!);
  await pending;
  assert.equal(answers()[0]?.id, "next-reply");
});

test("a cached background dashboard that already gained focus can confirm the spoken reply", async t => {
  const first = question();
  const second = question("Which cache?");
  const router = registry.voiceRouter!;
  const now = Date.now();
  const start = performance.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  t.mock.method(performance, "now", () => start + (Date.now() - now));
  t.after(router.openCards.connect("first"));
  t.after(router.openCards.connect("second"));
  const report = (id: string, focused: boolean, headers: Record<string, string> = {}) => put("/api/voice/open-cards", {
    windowId: id, focused, cards: [{ kind: "question", id: id === "first" ? first.id : second.id, focused }],
  }, headers);
  const requests = new Map<string, number>();
  const publish = registry.emitQuestionEvent.bind(registry);
  t.mock.method(registry, "emitQuestionEvent", (event: Parameters<typeof publish>[0]) => {
    if (event.type === "voice_confirm_focus") requests.set(event.windowId, event.sequence);
    else publish(event);
  });
  for (const beforeSpeech of [true, false]) {
    await report("second", false);
    assert.equal((await report("first", true, { "x-voice-calibrating": "1", "x-voice-observation-id": "1" })).status, 200);
    requests.clear();
    t.mock.timers.tick(100);
    const capturedAt = Date.now();
    const reply = router.accept({ id: "switch-" + beforeSpeech, text: "reply, tomorrow", capturedAt, backend: "fluidaudio", words: [] });
    assert.deepEqual([...requests.keys()].sort(), ["first", "second"]);
    t.mock.timers.tick(100);
    const observed = start + (capturedAt - now) + (beforeSpeech ? -50 : 50);
    await report("second", true, { "x-voice-confirm-focus": String(requests.get("second")), "x-voice-cards-observed-at-ms": String(Math.floor(observed)) });
    await report("first", false, { "x-voice-confirm-focus": String(requests.get("first")) });
    await reply;
    if (beforeSpeech) {
      assert.deepEqual(answers().map(a => a.reviewId), [second.id]);
      await say("cancel");
    } else assert.deepEqual(answers(), []);
    assert.equal(registry.getReview(first.id)?.status, "pending");
  }
});

test("a confirmation that narrows a held focus observation accepts the reply its first wide bounds left uncertain", async t => {
  mockCaptureClock(t);
  const router = registry.voiceRouter!;
  const first = question();
  const second = question("Which cache?");
  const requests: number[] = [];
  const publish = registry.emitQuestionEvent.bind(registry);
  t.mock.method(registry, "emitQuestionEvent", (event: Parameters<typeof publish>[0]) => {
    if (event.type === "voice_confirm_focus") requests.push(event.sequence);
    else publish(event);
  });
  const at = () => Math.floor(performance.now());
  for (const narrowed of [false, true]) {
    const windowId = "refined-clock-" + narrowed;
    const disconnect = router.openCards.connect(windowId, true);
    let revision = 0;
    const report = (focus: string, observationId: number, [earliest, latest]: number[], confirm?: number) => put("/api/voice/open-cards", {
      windowId, focused: true, cards: [first, second].map(q => ({ kind: "question", id: q.id, focused: q.id === focus })),
    }, { "x-voice-focus-at-us": "100", "x-voice-report-revision": String(++revision), "x-voice-observation-id": String(observationId),
      "x-voice-cards-earliest-at-ms": String(earliest), "x-voice-cards-observed-at-ms": String(latest),
      ...(confirm !== undefined && { "x-voice-confirm-focus": String(confirm) }) });
    assert.equal((await report(first.id, 1, [at(), at()])).status, 200);
    t.mock.timers.tick(100);
    const focusedAt = at();
    // One 90 ms round trip during the dashboard's startup burst calibrated this clock.
    const wide = [focusedAt - 2, focusedAt + 88];
    t.mock.timers.tick(40);
    requests.length = 0;
    const reply = router.accept({ id: "refined-" + narrowed, text: "reply, tomorrow", capturedAt: Date.now(), backend: "fluidaudio", words: [] });
    t.mock.timers.tick(20);
    // The new focus report reaches the daemon only after the reply.
    assert.equal((await report(second.id, 2, wide)).status, 200);
    assert.equal(requests.length, 1);
    // A refined clock re-reports the same observation with narrower bounds.
    assert.equal((await report(second.id, 2, narrowed ? [focusedAt - 1, focusedAt + 2] : wide, requests[0])).status, 200);
    await reply;
    if (narrowed) {
      assert.deepEqual(answers().map(a => a.reviewId), [second.id]);
      await say("cancel");
    } else {
      assert.deepEqual(answers(), []);
      assert.equal(cards.at(-1)?.reason, "question-notice");
    }
    assert.equal(registry.getReview(first.id)?.status, "pending");
    disconnect();
  }
});

test("a reply before the first dashboard report requires a fresh card visible at speech capture", async t => {
  const router = registry.voiceRouter!;
  const now = Date.now();
  const start = performance.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  t.mock.method(performance, "now", () => start + Date.now() - now);
  // Any pause between the two real reads above is frozen into the mocked pair's skew. Re-sample
  // it on these clocks, as `mockCaptureClock` does, or the router sees a wall-clock step.
  router.reset();
  const q = question();
  const requests = new Map<string, number>();
  const publish = registry.emitQuestionEvent.bind(registry);
  t.mock.method(registry, "emitQuestionEvent", (event: Parameters<typeof publish>[0]) => {
    if (event.type === "voice_confirm_focus") requests.set(event.windowId, event.sequence);
    else publish(event);
  });
  for (const eligible of [true, false]) {
    const id = "new-dashboard-" + eligible;
    const leave = router.openCards.connect(id, true);
    try {
      t.mock.timers.tick(100);
      const at = Date.now();
      const reply = router.accept({ id: "first-report-" + eligible, text: "reply, tomorrow", capturedAt: at, backend: "fluidaudio", words: [] });
      assert.ok(requests.get(id));
      assert.deepEqual(answers(), []);
      t.mock.timers.tick(100);
      const stamp = start + (at - now) + (eligible ? -50 : 50);
      await put("/api/voice/open-cards", { windowId: id, focused: true, cards: [{ kind: "question", id: q.id, focused: true }] }, {
        "x-voice-confirm-focus": String(requests.get(id)), "x-voice-cards-observed-at-ms": String(Math.floor(stamp)),
      });
      await reply;
      if (eligible) {
        assert.equal(answers()[0]?.reviewId, q.id);
        assert.equal(answers()[0]?.text, "tomorrow");
        await say("cancel");
      } else {
        assert.deepEqual(answers(), []);
        assert.match(cards.at(-1)?.detail ?? "", /again/i);
      }
    } finally { leave(); }
  }
});

test("exact option labels normalize trailing punctuation on both sides and still require uniqueness", async t => {
  const title = "Start the build?";
  const ask = t.mock.method(model, "decide", () => ({ rung: "none", answers: [{ choice: null, confidence: 0 }], detail: "" }));
  for (const duplicate of [false, true]) {
    const options = [{ id: "run", label: "Run now?" }, { id: "later", label: duplicate ? "Run now!" : "Wait." }];
    const q = reviews.create("sdk:Steve", "input", title, title, [{ id: "q", question: title, allowOther: true, options }]);
    await show([q.id]);
    await say("reply, RUN NOW!");
    if (duplicate) {
      assert.equal(ask.mock.callCount(), 1);
      assert.deepEqual(answers()[0]?.selections?.[0]?.selected, []);
    } else {
      assert.equal(ask.mock.callCount(), 0);
      assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["run"]);
      assert.equal(answers()[0]?.selections?.[0]?.other, null);
    }
    await say("cancel");
    reviews.resolve(q.id, "dismiss", null);
  }
});

test("named choice and Other dictation use the focus confirmed for that utterance", async t => {
  const now = Date.now();
  const connected = performance.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  t.mock.method(performance, "now", () => connected + (Date.now() - now));
  const first = question();
  const second = question("Which cache?");
  await show([first.id, second.id], first.id);
  t.mock.timers.tick(10);
  let sequence = 0;
  const publish = registry.emitQuestionEvent.bind(registry);
  t.mock.method(registry, "emitQuestionEvent", (event: Parameters<typeof publish>[0]) => {
    if (event.type === "voice_confirm_focus") sequence = event.sequence;
    else publish(event);
  });
  const speak = (id: string, text: string) => registry.voiceRouter!.accept({ id, text, capturedAt: Date.now(), backend: "fluidaudio", words: [] });
  const confirm = (ids: string[], focused?: string) => put("/api/voice/open-cards", {
    windowId: "voice-question-test", focused: true, cards: ids.map(id => ({ kind: "question", id, focused: id === focused })),
  }, { "x-voice-confirm-focus": String(sequence), "x-voice-cards-observed-at-ms": "0" });
  const choice = speak("named-switch", "Steve, option B");
  assert.ok(sequence > 0);
  assert.deepEqual(answers(), []);
  await confirm([first.id, second.id], second.id);
  await choice;
  assert.equal(answers()[0]?.reviewId, second.id);
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["postgres"]);
  await say("cancel");
  reviews.resolve(first.id, "dismiss", null);
  t.mock.timers.tick(1); // This dictation starts after the original question closed.
  const dictation = speak("named-closed", "Steve, answer: a different database");
  await confirm([]);
  await dictation;
  assert.deepEqual(answers(), []);
  assert.equal(cards.at(-1)?.detail, "No matching option.");
});

test("an ambiguous spoken name keeps answer intent through the recipient pick", async t => {
  const will = roster.find(row => row.name === "Will")!;
  const name = will.name;
  will.name = "Steve";
  t.after(() => { will.name = name; });
  const first = question();
  const second = question("Which version?", will.sessionId!);
  await say("Steve, option B", "select-recipient");
  const picker = cards.at(-1)!;
  assert.equal(picker.state, "unsure");
  assert.deepEqual(new Set(picker.candidates.map(c => c.target?.sessionId)), new Set([first.sessionId, second.sessionId]));
  assert.equal((await act(picker.id, "pick", { id: will.key })).status, 200);
  assert.equal(answers()[0]?.reviewId, second.id);
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["postgres"]);
  assert.deepEqual(queued("Will"), []);
});

test("an ambiguous call sign routes multi-badge speech as an answer only for checkbox candidates", async t => {
  mockCaptureClock(t);
  const steve = roster.find(row => row.name === "Steve")!;
  const will = roster.find(row => row.name === "Will")!;
  const name = will.name;
  will.name = steve.name;
  t.after(() => { will.name = name; });

  const decisions = [{ id: "checks", question: "Which checks?", multiSelect: true,
    options: [{ id: "build", label: "Build" }, { id: "lint", label: "Lint" }] }];
  const first = reviews.create(steve.sessionId!, "input", "Which checks?", "Which checks?", decisions);
  const second = reviews.create(will.sessionId!, "input", "Which checks?", "Which checks?", decisions);
  const recipients = new Set([steve.sessionId, will.sessionId]);

  const answerId = "ambiguous-checkbox-answer";
  await say("Steve, select A B", answerId);
  const answerPicker = cards.at(-1)!;
  assert.equal(answerPicker.id, answerId);
  assert.equal(answerPicker.state, "unsure");
  assert.deepEqual(new Set(answerPicker.candidates.map(c => c.target?.sessionId)), recipients);
  assert.deepEqual(answers(), []);
  assert.equal((await act(answerId, "pick", { id: will.key })).status, 200);
  assert.equal(answers()[0]?.reviewId, second.id);
  assert.deepEqual(answers()[0]?.selections, [{ decisionId: "checks", selected: ["build", "lint"], other: null }]);
  assert.deepEqual(queued("Will"), []);
  await say("cancel");

  reviews.resolve(second.id, "dismiss", null);
  t.mock.timers.tick(10);
  const radio = question("Which version?", will.sessionId!);
  const messageId = "ambiguous-checkbox-message";
  await say("Steve, select A B", messageId);
  await registry.voiceRouter!.resolution(messageId);
  const messagePicker = cards.at(-1)!;
  assert.equal(messagePicker.id, messageId);
  assert.equal(messagePicker.state, "unsure");
  assert.deepEqual(new Set(messagePicker.candidates.map(c => c.target?.sessionId)), recipients);
  assert.equal((await act(messageId, "pick", { id: steve.key })).status, 200);
  assert.deepEqual(answers(), []);
  assert.equal((await act(messageId, "send-now")).status, 200);
  assert.deepEqual(queued("Steve"), ["select A B"]);
  assert.equal(registry.getReview(first.id)?.status, "pending");
  assert.equal(registry.getReview(radio.id)?.status, "pending");
});

test("only the unambiguous question picker at speech time accepts an ordinal", async t => {
  const now = mockCaptureClock(t);
  const q = question();
  question("Which cache?");
  await say("Steve, answer: Postgres", "older-picker");
  t.mock.timers.tick(10);
  await say("Steve, answer: SQLite", "newer-picker");
  t.mock.timers.tick(10);
  const capturedAt = Date.now();
  t.mock.timers.tick(10);
  await act("older-picker", "cancel");
  const send = (id: string, text: string, at: number) => registry.voiceRouter!.accept({ id, text, capturedAt: at, backend: "fluidaudio", words: [] });
  await send("late-first", "first", capturedAt);
  await send("letter", "the B.", now + 30);
  assert.deepEqual(answers(), []);
  t.mock.timers.tick(5);
  await send("fresh-first", "the first", Date.now());
  assert.equal(answers()[0]?.reviewId, q.id);
});

test("a wall-only capture spanning a rollback cannot answer a later question", async t => {
  const now = Date.now();
  let elapsed = performance.now();
  t.mock.method(performance, "now", () => elapsed);
  t.mock.timers.enable({ apis: ["Date"], now });
  registry.voiceRouter!.reset();
  t.mock.timers.tick(20);
  elapsed += 20;
  const capturedAt = Date.now();
  elapsed += 100;
  t.mock.timers.setTime(now - 200);
  const q = question();
  elapsed += 251;
  t.mock.timers.tick(251);
  await registry.voiceRouter!.accept({ id: "wall-only", text: "Steve, option B", capturedAt, backend: "fluidaudio", words: [] });
  assert.deepEqual(answers(), []);
  assert.match(cards.at(-1)?.detail ?? "", /clock changed/);
  assert.equal(registry.getReview(q.id)?.status, "pending");
  assert.deepEqual(queued("Steve"), []);
});

test("the inline answer holds its session until cancelled", async () => {
  const q = question();
  await show([q.id]);
  await say("Steve, option B", "inline-hold");
  assert.equal(answers()[0]?.footerWindowId, "voice-question-test");
  assert.equal(registry.voiceRouter!.holdsSession(q.sessionId), true);
  await say("cancel");
  assert.equal(registry.voiceRouter!.holdsSession(q.sessionId), false);
});

test("opening a picked question cannot be acknowledged by a dashboard that has lost focus", async t => {
  const q = question();
  const router = registry.voiceRouter!;
  const windows = router.openCards;
  t.after(windows.connect("picker-home"));
  t.after(windows.connect("new-foreground"));
  const report = (id: string, focused: boolean, stamp: number, sequence?: number) =>
    windows.report({ windowId: id, focused, cards: [{ kind: "question", id: q.id, focused: true }] },
      { focusAtUs: stamp, confirmed: sequence });
  report("picker-home", true, 10);
  const opened = await windows.openQuestion(q.id, (id, seq) => { report(id, true, 10, seq); }, id => {
    report("new-foreground", true, 20);
    report(id, false, 10);
    return true;
  }, AbortSignal.timeout(1000));
  assert.equal(opened, false);
  assert.equal(windows.footerOwner(q.id), "new-foreground");
});

test("with the Cancel window Off, a spoken answer followed by a separated Cancel is never submitted", async () => {
  await put("/api/voice/config", { cancelWindow: { enabled: false } });
  const q = question();
  await say("Steve, option A, bagel, cancel", "answer-then-cancel");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(registry.getReview(q.id)?.status, "pending", "the capture held its Cancel before the answer was submitted");
  // Without the Cancel, the held answer is submitted once the capture has routed.
  await say("Steve, option A, bagel, Will, check it", "answer-then-message");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(registry.getReview(q.id)?.status, "answered");
  assert.deepEqual(queued("Will"), ["check it"]);
});

test("pick, choose and select answer like option, and fall back to a message when no question is open", async () => {
  for (const [i, text] of ["pick B", "select A B"].entries()) {
    const id = "no-question-" + i;
    await say("Steve, " + text, id);
    assert.deepEqual(answers(), [], text);
    assert.equal((await act(id, "send-now")).status, 200);
    assert.equal(queued("Steve").at(-1), text);
  }
  const q = question();
  await show([q.id]);
  for (const text of ["Steve, pick B", "Steve, choose option two", "Steve, select the second one", "Steve, I pick two.", "Steve, pick b"]) {
    await say(text);
    assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["postgres"], text);
    await say("cancel");
  }
  // Ordinary phrases stay messages even beside an open question.
  for (const [i, text] of ["select A B", "pick a name for the branch", "select it", "pick up", "choose me", "pick us"].entries()) {
    await say("Steve, " + text, "pick-message-" + i);
    assert.deepEqual(answers(), [], text);
    assert.equal((await act("pick-message-" + i, "send-now")).status, 200);
    assert.equal(queued("Steve").at(-1), text, text + " stays a message");
  }
});

test("named multi-badge commands answer a checkbox question and stay messages with mixed question types", async t => {
  mockCaptureClock(t);
  const checkbox = reviews.create("sdk:Steve", "input", "Which checks?", "Which checks?", [{ id: "checks", question: "Which checks?",
    multiSelect: true, options: [{ id: "build", label: "Build" }, { id: "lint", label: "Lint" }] }]);
  await show([checkbox.id]);
  await say("Steve, select A B");
  assert.deepEqual(answers()[0]?.selections, [{ decisionId: "checks", selected: ["build", "lint"], other: null }]);
  await say("cancel");

  const radio = question();
  await show([checkbox.id, radio.id], checkbox.id);
  await say("Steve, select A B", "mixed-question-message");
  assert.deepEqual(answers(), []);
  assert.equal((await act("mixed-question-message", "send-now")).status, 200);
  assert.equal(queued("Steve").at(-1), "select A B");
  await say("reply, select A B");
  assert.equal(answers()[0]?.reviewId, checkbox.id);
  assert.deepEqual(answers()[0]?.selections, [{ decisionId: "checks", selected: ["build", "lint"], other: null }]);
  await say("cancel");

  t.mock.timers.tick(10);
  const capturedAt = Date.now();
  t.mock.timers.tick(10);
  reviews.resolve(radio.id, "dismiss", null);
  await show([checkbox.id], checkbox.id);

  const id = "mixed-question-delayed-message";
  await registry.voiceRouter!.accept({ id, capturedAt, text: "Steve, select A B", backend: "fluidaudio", words: [] });
  assert.deepEqual(answers(), []);
  assert.equal((await act(id, "send-now")).status, 200);
  assert.deepEqual(queued("Steve"), ["select A B", "select A B"]);
});

test("a named checkbox answer captured before its question closes never queues a message", async t => {
  mockCaptureClock(t);
  const checkbox = reviews.create("sdk:Steve", "input", "Which checks?", "Which checks?", [{ id: "checks", question: "Which checks?",
    multiSelect: true, options: [{ id: "build", label: "Build" }, { id: "lint", label: "Lint" }] }]);
  await show([checkbox.id]);
  t.mock.timers.tick(10);
  const capturedAt = Date.now();
  t.mock.timers.tick(10);
  reviews.resolve(checkbox.id, "dismiss", null);

  const id = "delayed-checkbox-answer";
  await registry.voiceRouter!.accept({ id, capturedAt, text: "Steve, select A B", backend: "fluidaudio", words: [] });
  assert.deepEqual(answers(), []);
  assert.equal(cards.at(-1)?.reason, "question-notice");
  assert.equal((await act(id, "send-now")).status, 409);
  assert.deepEqual(queued("Steve"), []);
});

test("with card fill on, unnamed speech answers only a focused question card", async t => {
  mockCaptureClock(t);
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: false }); });
  const q = question();
  await say("option two");
  assert.deepEqual(answers(), [], "no card is showing");
  await show([q.id]);
  for (const text of ["option two", "S option B", "Yeah. Pick B.", "Postgres", "the second one"]) {
    await say(text);
    assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["postgres"], text);
    await say("cancel");
  }
  await say("we should wait for benchmarks");
  assert.deepEqual(answers()[0]?.selections, [{ decisionId: "q", selected: [], other: "we should wait for benchmarks" }]);
  await say("cancel");
  for (const text of ["Steve, check the build", "Steve, option B", "Steve, my answer is Postgres", "Steve, pick B"]) {
    await say(text, "named-" + text.length);
    assert.deepEqual(answers(), [], text);
    await act("named-" + text.length, "send-now");
    assert.equal(queued("Steve").at(-1), text.slice("Steve, ".length), "a call sign always sends a message");
  }
  assert.equal(registry.getReview(q.id)?.status, "pending");
});

test("with card fill on, “my answer is …” on a focused question answers only the words after it", async t => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: false }); });
  const q = question();
  await show([q.id]);
  await say("my answer is we should wait for benchmarks");
  assert.deepEqual(answers()[0]?.selections, [{ decisionId: "q", selected: [], other: "we should wait for benchmarks" }]);
  await say("cancel");
  await say("Yeah. My answer is option two");
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["postgres"]);
  await say("cancel");
  await say("my answer is");
  assert.deepEqual(answers(), [], "a bare “my answer is” answers nothing");
  assert.equal(registry.getReview(q.id)?.status, "pending");
});

test("a checkbox question takes several badges, or several options from the model", async t => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: false }); });
  const q = reviews.create("sdk:Steve", "input", "Which packages?", "Which packages?", [{ id: "q", question: "Which packages?", multiSelect: true,
    options: [{ id: "web", label: "web" }, { id: "server", label: "server" }, { id: "cli", label: "cli" }] }]);
  await show([q.id]);
  await say("A C");
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["web", "cli"]);
  await say("cancel");
  const decide = t.mock.method(model, "decide", () => ({ rung: "job", detail: "", answers: [
    { choice: "not-chosen", confidence: 1 }, { choice: "chosen", confidence: 1 }, { choice: "chosen", confidence: 1 }] }));
  await say("the server and the command line");
  assert.equal(decide.mock.calls[0]?.arguments[0]?.length, 3);
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["server", "cli"]);
});

test("spoken select commands match every subset of checkbox badges without the model", async t => {
  mockCaptureClock(t);
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: false }); });
  const labels = ["Build", "Lint", "Typecheck", "Smoke"];
  const q = reviews.create("sdk:Steve", "input", "Which checks?", "Which checks?", [{ id: "checks", question: "Which checks?",
    multiSelect: true, allowOther: true, options: labels.map(label => ({ id: label, label })) }]);
  await show([q.id]);
  const decide = t.mock.method(model, "decide");
  for (let mask = 1; mask < 2 ** labels.length; mask++) {
    const badges = [..."ABCD"].filter((_, i) => (mask & (1 << i)) !== 0);
    const selected = labels.filter((_, i) => (mask & (1 << i)) !== 0);
    const phrase = "select " + badges.join(" ");
    await say(phrase);
    assert.deepEqual(answers()[0]?.selections, [{ decisionId: "checks", selected, other: null }], phrase);
    await say("cancel");
  }
  await say("reply, choose D, B and D.");
  assert.deepEqual(answers()[0]?.selections, [{ decisionId: "checks", selected: ["Smoke", "Lint"], other: null }]);
  await say("cancel");
  await say("select A E");
  assert.equal(cards.at(-1)?.detail, "No matching option.");
  assert.deepEqual(answers(), []);
  assert.equal(decide.mock.callCount(), 0);
});

test("a checkbox question refuses letters past its options and keeps pending when the model fails", async t => {
  mockCaptureClock(t);
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: false }); });
  const q = reviews.create("sdk:Steve", "input", "Which targets?", "Which targets?", [{ id: "q", question: "Which targets?", multiSelect: true,
    options: [{ id: "mac", label: "macOS" }, { id: "linux", label: "Linux" }] }]);
  await show([q.id]);
  const decide = t.mock.method(model, "decide", () => { throw new Error("provider failed"); });
  for (const text of ["A C", "reply, B C"]) {
    await say(text);
    assert.equal(cards.at(-1)?.detail, "No matching option.", text);
    assert.deepEqual(answers(), [], text);
  }
  assert.equal(decide.mock.callCount(), 0, "badge letters never reach the model");
  for (const attempt of ["exception", "exhausted ladder"]) {
    if (attempt === "exhausted ladder") decide.mock.mockImplementation(() =>
      ({ rung: "none" as const, answers: [{ choice: null, confidence: 0 }, { choice: null, confidence: 0 }], detail: "job timed out", failed: true }));
    await say("both desktop platforms");
    assert.equal(cards.at(-1)?.detail, "Could not match an option. Try again.", attempt);
    assert.deepEqual(answers(), [], attempt);
    assert.equal(registry.voiceRouter!.pendingVoiceActions.length, 0, attempt);
    t.mock.timers.tick(1001);
    assert.equal(registry.getReview(q.id)?.status, "pending", attempt);
  }
  await say("A B");
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["mac", "linux"], "a retry with valid letters answers");
});

test("short dictated words on a checkbox question are an answer, not badges", async t => {
  mockCaptureClock(t);
  const q = reviews.create("sdk:Steve", "input", "Which targets?", "Which targets?", [{ id: "q", question: "Which targets?", multiSelect: true, allowOther: true,
    options: [{ id: "mac", label: "macOS" }, { id: "linux", label: "Linux" }] }]);
  await show([q.id]);
  const decide = t.mock.method(model, "decide", () => ({ rung: "job" as const, detail: "", answers: [{ choice: null, confidence: 0 }, { choice: null, confidence: 0 }] }));
  for (const text of ["do it", "up to me"]) {
    await say("reply, " + text);
    assert.notEqual(cards.at(-1)?.detail, "No matching option.", text);
    assert.deepEqual(answers()[0]?.selections, [{ decisionId: "q", selected: [], other: text }], text + " becomes the written answer");
    await say("cancel");
  }
  assert.equal(decide.mock.callCount(), 2, "the model reads short words before they become Other");
});

test("with card fill on, a negated choice does not answer a focused question", async t => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: false }); });
  const q = question();
  await show([q.id]);
  const decide = t.mock.method(model, "decide");
  for (const text of ["not option B", "don't pick B", "do not choose two"]) {
    await say(text);
    assert.deepEqual(answers(), [], text);
  }
  assert.equal(decide.mock.callCount(), 0);
  await say("option B");
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["postgres"]);
});

test("with card fill on, speech opening with No that is not a command still answers a focused question", async t => {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: false }); });
  const q = question("SQLite or Postgres?");
  await show([q.id]);
  const decide = t.mock.method(model, "decide", () => ({ rung: "job" as const, detail: "", answers: [{ choice: "sqlite", confidence: 1 }] }));
  await say("No, keep SQLite");
  assert.equal(decide.mock.callCount(), 1);
  assert.deepEqual(answers()[0]?.selections?.[0]?.selected, ["sqlite"]);
  await say("cancel");
  decide.mock.mockImplementation(() => ({ rung: "job" as const, detail: "", answers: [{ choice: null, confidence: 0 }] }));
  await say("Not yet");
  assert.deepEqual(answers()[0]?.selections, [{ decisionId: "q", selected: [], other: "Not yet" }], "an unmatched answer becomes the written reply");
});
