import { PLAN_APPROVAL_DECISION } from "../src/shared/managed-plans.ts";
import { PLAN_DECISION_LIMITS } from "../src/shared/protocol.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { applyFeatureFlagIntent, cards, model, post, queued, registry, reviews, say, readHeard, act } from "./helpers/voice-http.ts";
import { cardFillText, withoutRepeatedCallSign } from "../src/server/voice/plan-forms.ts";
import { VOICE_CARD_FILL_FLAG } from "../src/shared/voice.ts";
import { mockCaptureClock, put, question, answers } from "./helpers/voice-question.ts";

// Every test that speaks runs on `mockCaptureClock`. The shared `afterEach` resets the router while
// the previous test's mocks are still installed, so on real clocks the first capture can read the
// restored clocks as a wall-clock step, or a pause between two real clock reads can do the same on a
// loaded runner; either way the router refuses the capture as ambiguous and the fill never lands.
async function form(count = 3) {
  const review = reviews.create("sdk:Steve", "plan-decisions", "Cache plan", "Choose settings",
    ["cache", "expiry", PLAN_APPROVAL_DECISION].slice(0, count).map(id => ({
      id, question: id, options: [{ id: "a", label: "First" }, { id: "b", label: "Second" }],
    })));
  registry.voiceRouter!.openCards.connect("dashboard");
  const show = (open: boolean) => put("/api/voice/open-cards", { windowId: "dashboard", focused: true,
    cards: open ? [{ kind: "plan", id: review.id, sessionId: review.sessionId, focused: true }] : [] });
  assert.equal((await show(true)).status, 200);
  return { review, show, fill: () => registry.voiceRouter!.forms.get(review.id) };
}

test("fill-only ordinals include the appended approval. Submit requires an open dashboard and a live single-use id", async t => {
  mockCaptureClock(t);
  const { review, show, fill } = await form();
  let submitId = "";
  t.after(registry.subscribe(event => { if (event.type === "voice_form_submit") submitId = event.submitId; }));
  const resolve = () => post("/api/reviews/" + review.id + "/resolve", { action: "answer", response: "Approved", selections: fill()?.selections, voiceSubmitId: submitId });
  await say("Steve, first one B, second one A");
  assert.deepEqual(fill()?.selections.map(s => s.selected), [["b"], ["a"]]);
  await say("reply, submit");
  assert.ok(submitId);
  assert.equal((await post("/api/voice/form-submit/" + submitId + "/refuse", { missing: 3 })).status, 200);
  assert.match(cards.at(-1)!.detail!, /third one/);
  await say("reply, third one A");
  const filled = fill();
  assert.equal(filled?.selections[2]?.decisionId, PLAN_APPROVAL_DECISION);
  await show(false);
  await say("Steve, submit");
  assert.equal(cards.at(-1)?.reason, "form-not-open");
  assert.deepEqual(fill(), filled);
  await show(true);
  await say("Steve, submit");
  t.mock.timers.tick(5000);
  assert.equal(cards.at(-1)?.reason, "form-not-open");
  assert.equal((await resolve()).status, 409);
  assert.equal(registry.getReview(review.id)?.status, "pending");
  assert.deepEqual(queued("Steve"), []);
  await say("Steve, submit");
  assert.equal((await resolve()).status, 200);
  assert.equal(registry.getReview(review.id)?.status, "answered");
  assert.equal((await resolve()).status, 409);
  assert.equal(fill(), undefined);
  await say("Steve, submit", "plain");
  await act("plain", "send-now");
  assert.ok(queued("Steve").some(s => s.includes("submit")));
});

test("the appended approval on a full-size plan accepts its printed, spoken and numeric positions and submits", async t => {
  mockCaptureClock(t);
  const ids = Array.from({ length: PLAN_DECISION_LIMITS.decisions }, (_, i) => "decision-" + i);
  ids.push(PLAN_APPROVAL_DECISION);
  const review = reviews.create("sdk:Steve", "plan-decisions", "Full plan", "Choose", ids.map(id => ({
    id, question: id, options: [{ id: "approve", label: "Approve" }, { id: "revise", label: "Revise" }],
  })));
  const router = registry.voiceRouter!;
  t.after(router.openCards.connect("dashboard"));
  assert.equal((await put("/api/voice/open-cards", { windowId: "dashboard", focused: true,
    cards: [{ kind: "plan", id: review.id, sessionId: review.sessionId, focused: true }] })).status, 200);
  for (const [words, option] of [["101st one B", "revise"], ["one hundred first one A", "approve"], ["101 one B", "revise"]]) {
    await say("Steve, " + words);
    assert.deepEqual(router.forms.get(review.id)?.selections, [{ decisionId: PLAN_APPROVAL_DECISION, selected: [option], other: null }]);
  }
  let submitId = "";
  t.after(registry.subscribe(event => { if (event.type === "voice_form_submit") submitId = event.submitId; }));
  await say("Steve, submit");
  assert.ok(submitId);
  const selections = ids.slice(0, -1).map(decisionId => ({ decisionId, selected: ["approve"], other: null }));
  const resolved = await post("/api/reviews/" + review.id + "/resolve", { action: "answer", response: "Revise",
    selections: [...selections, ...router.forms.get(review.id)!.selections], voiceSubmitId: submitId });
  assert.equal(resolved.status, 200);
  assert.equal(registry.getReview(review.id)?.status, "answered");
});

test("clearing voice history during an option match discards its eventual fill and notice", async t => {
  mockCaptureClock(t);
  const { review, fill } = await form(1);
  const decide = t.mock.method(model, "decide", async () => {
    registry.voiceRouter!.clearActionsAndHistory();
    return { rung: "job", answers: [{ choice: "b", confidence: 1 }], detail: "retired match" };
  });
  await say("Steve, first one the alternative database", "retired-match");
  assert.equal(decide.mock.callCount(), 1);
  assert.deepEqual(cards.filter(c => c.id === "retired-match"), []);
  assert.equal(fill(), undefined);
  assert.deepEqual(await readHeard(), []);
  assert.equal(registry.getReview(review.id)?.status, "pending");
});

for (const surface of ["closed inbox", "focused Report reply"] as const) {
  test(`a named fill for a closed plan is refused with a ${surface}`, async t => {
    mockCaptureClock(t);
    const { review, fill } = await form(1);
    await say("Steve, first one A");
    const report = { kind: "report", id: "report", sessionId: review.sessionId, focused: true, actions: ["reply"] };
    const open = await put("/api/voice/open-cards", { windowId: "dashboard", focused: true,
      cards: surface === "closed inbox" ? [] : [report] });
    assert.equal(open.status, 200);
    await say("Steve, first one B", "closed-plan-fill");
    const notice = cards.at(-1);
    assert.equal(notice?.id, "closed-plan-fill");
    assert.equal(notice.reason, "form-not-open");
    assert.equal(notice.state, "cancelled");
    assert.match(notice.detail ?? "", /Open Steve's plan form and say your choice again/);
    assert.deepEqual(registry.voiceRouter!.activeCards(), []);
    assert.deepEqual(queued("Steve"), []);
    assert.deepEqual(fill()?.selections[0]?.selected, ["a"]);
    assert.equal(registry.getReview(review.id)?.status, "pending");
  });
}

test("an unavailable option and an out-of-range ordinal each show a refusal and preserve the pending draft", async t => {
  mockCaptureClock(t);
  const { review, fill } = await form(3);
  await say("Steve, first one B, second one A");
  const draft = structuredClone(fill());
  assert.deepEqual(draft?.selections.map(s => s.selected), [["b"], ["a"]]);

  let dashboardFills = 0;
  t.after(registry.subscribe(event => {
    if (event.type === "voice_form_fill" && event.reviewId === review.id) dashboardFills++;
  }));
  for (const [id, words] of [["invalid-option", "Steve, first one C"], ["invalid-ordinal", "Steve, fourth one A"]] as const) {
    await say(words, id);
    const notice = cards.at(-1);
    assert.ok(notice);
    assert.equal(notice.id, id);
    assert.equal(notice.reason, "question-notice");
    assert.equal(notice.detail, "No matching decision. Say its position and option letter.");
    assert.equal(dashboardFills, 0);
    assert.deepEqual(fill(), draft);
    assert.equal(registry.getReview(review.id)?.status, "pending");
  }
});

test("named commands require focus among two matching plans while unnamed replies follow the focused card", async t => {
  mockCaptureClock(t);
  const { review, fill } = await form(1);
  const other = reviews.create(review.sessionId, "plan-decisions", "Another plan", "Choose", review.decisions!);
  const focus = (id: string) => put("/api/voice/open-cards", { windowId: "dashboard", focused: true, cards: [
    ...[review, other].map(r => ({ id: r.id, kind: "plan", sessionId: r.sessionId, focused: id === r.id })),
    { id: "report", kind: "report", sessionId: review.sessionId, focused: id === "report", actions: ["reply"] },
  ] });
  await focus("report");
  await say("Steve, first one A");
  assert.match(cards.at(-1)?.detail ?? "", /focus the plan/i);
  await say("Steve, submit");
  assert.match(cards.at(-1)?.detail ?? "", /focus the plan/i);
  assert.equal(fill(), undefined);
  assert.equal(registry.voiceRouter!.forms.get(other.id), undefined);
  await say("reply, first one A", "dictate");
  assert.equal(registry.voiceRouter!.activeCards().find(c => c.id === "dictate")?.reason, "inbox-action");
  await focus(review.id);
  await say("Steve, first one B");
  assert.deepEqual(fill()?.selections[0]?.selected, ["b"]);
  assert.equal(registry.voiceRouter!.forms.get(other.id), undefined);
});

test("a spoken submit refuses a complete form during an earlier async fill and a retry uses the new choice", async t => {
  mockCaptureClock(t);
  const { review, fill } = await form(1);
  await say("Steve, first one A");
  assert.deepEqual(fill()?.selections[0]?.selected, ["a"]);
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(model, "decide", async () => {
    start();
    await released;
    return { rung: "job", answers: [{ choice: "b", confidence: 1 }], detail: "delayed match" };
  });
  let submitId = "";
  let fillCapture: number | undefined;
  t.after(registry.subscribe(event => {
    if (event.type === "voice_form_submit") submitId = event.submitId;
    if (event.type === "voice_form_fill") fillCapture = event.capturedAtMonotonicMs;
  }));
  const capture = performance.now();
  const changing = say("Steve, first one the alternative database");
  await started;
  try {
    t.mock.timers.tick(500);
    await say("Steve, submit");
    assert.equal(submitId, "");
    assert.match(cards.at(-1)?.detail ?? "", /still matching/i);
    assert.equal(registry.getReview(review.id)?.status, "pending");
  } finally {
    release();
    await changing;
  }
  assert.ok(fillCapture !== undefined && Math.abs(fillCapture - capture) <= 2, "the dashboard receives the time of speech before the slow match");
  assert.deepEqual(fill()?.selections[0]?.selected, ["b"]);
  await say("Steve, submit");
  assert.ok(submitId);
  const response = await post(`/api/reviews/${review.id}/resolve`, {
    action: "answer", response: "Second", selections: fill()?.selections, voiceSubmitId: submitId,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(registry.getReview(review.id)?.selections?.[0]?.selected, ["b"]);
});

test("resolve refuses an incomplete selection payload with a live voice submit ID and leaves the review pending", async t => {
  mockCaptureClock(t);
  const { review, fill } = await form(2);
  let submitId = "";
  t.after(registry.subscribe(event => { if (event.type === "voice_form_submit") submitId = event.submitId; }));
  await say("Steve, first one B");
  await say("Steve, submit");
  assert.ok(submitId);
  const selections = fill()?.selections;
  assert.deepEqual(selections?.map(s => s.decisionId), ["cache"]);
  const response = await post(`/api/reviews/${review.id}/resolve`, {
    action: "answer", response: "First one B", selections, voiceSubmitId: submitId,
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Answer every decision first." });
  assert.equal(registry.getReview(review.id)?.status, "pending");
});

test("an overdue submit ID cannot resolve the form before its timeout callback gets to run", async t => {
  mockCaptureClock(t);
  const { review, fill } = await form(1);
  let submitId = "";
  t.after(registry.subscribe(event => { if (event.type === "voice_form_submit") submitId = event.submitId; }));
  await say("Steve, first one B");
  await say("Steve, submit");
  assert.ok(submitId);
  const afterDeadline = performance.now() + 5001;
  t.mock.method(performance, "now", () => afterDeadline);
  const response = await post("/api/reviews/" + review.id + "/resolve", {
    action: "answer", response: "Second", selections: fill()?.selections, voiceSubmitId: submitId,
  });
  assert.equal(response.status, 409);
  assert.equal(cards.at(-1)?.reason, "form-not-open");
  assert.equal(registry.getReview(review.id)?.status, "pending");
});

test("a plan capture spanning an ambiguous wall-clock rollback is refused before checking card timing", async t => {
  const now = Date.now();
  let elapsed = performance.now();
  t.mock.method(performance, "now", () => elapsed);
  t.mock.timers.enable({ apis: ["Date"], now });
  const router = registry.voiceRouter!;
  router.reset();
  const { fill } = await form(1);
  elapsed += 20;
  t.mock.timers.tick(20);
  const capturedAt = Date.now();
  await say("Steve, first one A");
  elapsed += 100;
  t.mock.timers.setTime(now - 200);
  question("Which database?");
  elapsed += 251;
  t.mock.timers.tick(251);
  const timing = t.mock.method(router.openCards, "captureTiming");
  await router.accept({ id: "ambiguous-fill", text: "Steve, first one B", capturedAt, backend: "fluidaudio", words: [] });
  assert.equal(timing.mock.callCount(), 0);
  assert.equal(cards.at(-1)?.detail, "The open card changed. Say it again.");
  assert.deepEqual(fill()?.selections[0]?.selected, ["a"]);
});

test("a fill captured before submit but routed after token issuance revokes the stale draft", async t => {
  const now = mockCaptureClock(t);
  const { review, fill } = await form(1);
  let submitId = "";
  t.after(registry.subscribe(event => { if (event.type === "voice_form_submit") submitId = event.submitId; }));
  await say("Steve, first one A");
  const stale = fill()?.selections;
  t.mock.timers.tick(200);
  await say("Steve, submit", "original-submit");
  assert.ok(submitId);
  await registry.voiceRouter!.accept({ id: "delayed-fill", capturedAt: now + 100, text: "Steve, first one B", backend: "fluidaudio", words: [] });
  const resolve = (selections: typeof stale) => post("/api/reviews/" + review.id + "/resolve", {
    action: "answer", response: "Cache choice", selections, voiceSubmitId: submitId,
  });
  assert.equal((await resolve(stale)).status, 409);
  assert.match(cards.findLast(c => c.id === "original-submit")?.detail ?? "", /say .*submit.* again/i);
  assert.equal(registry.getReview(review.id)?.status, "pending");
  await say("Steve, submit");
  assert.equal((await resolve(fill()?.selections)).status, 200);
  assert.deepEqual(registry.getReview(review.id)?.selections?.[0]?.selected, ["b"]);
});

test("fills stay outside cancel and correction order and clear on opt-out", async t => {
  mockCaptureClock(t);
  const { fill } = await form(2);
  await say("Will, check the build");
  await say("Steve first one B second one A");
  assert.deepEqual(fill()?.selections.map(s => s.selected), [["b"], ["a"]]);
  await say("cancel");
  await say("cancel");
  assert.equal((await readHeard()).at(0)?.rule, "nothing-pending");
  assert.deepEqual(queued("Will"), []);
  question("What database?", "sdk:Will");
  await say("Will, option B");
  await say("Steve, second one B");
  await say("no, A");
  assert.equal(answers()[0]?.text, "SQLite");
  assert.deepEqual(fill()?.selections.map(s => s.selected), [["b"], ["b"]]);
  await put("/api/voice/config", { planFormsByVoice: false });
  assert.equal(fill(), undefined);
  await say("Steve, first one B", "ordinary");
  assert.equal(registry.voiceRouter!.activeCards().find(c => c.id === "ordinary")?.parts[0]?.text, "first one B");
  await put("/api/voice/config", { planFormsByVoice: true });
});

test("a fill expires ten minutes after the dashboard last reported the form open", async t => {
  mockCaptureClock(t);
  const { show, fill } = await form(2);
  await say("Steve, first one B");
  assert.ok(fill());
  t.mock.timers.tick(599_000);
  await show(true);
  t.mock.timers.tick(599_999);
  assert.ok(fill());
  t.mock.timers.tick(1);
  assert.equal(fill(), undefined);
});

test("a slow option lookup preserves later picks and cannot repopulate a retired form", async () => {
  const { review, fill } = await form(2);
  const forms = registry.voiceRouter!.forms;
  const older = forms.beginFill(review.id, 10);
  const later = forms.beginFill(review.id, 11);
  const choice = (decisionId: string, option: string) => ({ decisionId, selected: [option], other: null });
  later.apply([choice("cache", "a")]);
  assert.deepEqual(older.apply([choice("cache", "b"), choice("expiry", "b")]), [choice("expiry", "b")]);
  later.finish();
  assert.ok(forms.isMatching(review.id), "the other request is still matching");
  assert.deepEqual(fill()?.selections, [choice("cache", "a"), choice("expiry", "b")]);
  forms.clear();
  forms.observed(review.id);
  assert.equal(forms.isMatching(review.id), false);
  assert.equal(older.apply([choice("expiry", "a")]), null);
  assert.equal(fill(), undefined);
  older.finish();
  assert.equal(later.apply([choice("cache", "b")]), null);
  assert.equal(fill(), undefined);
});

test("several badges tick a checkbox decision, a bare ordinal before badges starts a clause, and a repeated call sign still fills", async t => {
  mockCaptureClock(t);
  const options = ["pick", "choose", "select", "go with"].map((label, i) => ({ id: "o" + i, label }));
  const review = reviews.create("sdk:Steve", "plan-decisions", "Verbs plan", "Choose verbs", [
    { id: "verbs", question: "Verbs", multiSelect: true, options },
    { id: "fallback", question: "Fallback", options: [{ id: "a", label: "Message" }, { id: "b", label: "Notice" }] },
    { id: "bare", question: "Bare letters", options: [{ id: "a", label: "No" }, { id: "b", label: "Yes" }] },
  ]);
  registry.voiceRouter!.openCards.connect("dashboard");
  assert.equal((await put("/api/voice/open-cards", { windowId: "dashboard", focused: true,
    cards: [{ kind: "plan", id: review.id, sessionId: review.sessionId, focused: true }] })).status, 200);
  const fill = () => registry.voiceRouter!.forms.get(review.id)?.selections.map(s => [s.decisionId, s.selected]);
  await say("Steve Steve first one A B C second one A third A");
  assert.deepEqual(fill(), [["verbs", ["o0", "o1", "o2"]], ["fallback", ["a"]], ["bare", ["a"]]]);
  await say("Steve, first one A, C and D");
  assert.deepEqual(fill()?.[0], ["verbs", ["o0", "o2", "o3"]]);
  // A radio decision takes one option. Several badges refuse and keep the draft.
  await say("Steve, second one A B");
  assert.equal(cards.at(-1)?.reason, "question-notice");
  assert.deepEqual(fill()?.[1], ["fallback", ["a"]]);
});

test("card fill text drops fillers and stray leading sounds only before a fixed card phrase", () => {
  assert.deepEqual(cardFillText("Yeah. First one A C. Second A."), { text: "First one A C. Second A.", fixed: true });
  assert.deepEqual(cardFillText("S option A"), { text: "option A", fixed: true });
  assert.deepEqual(cardFillText("um so pick B"), { text: "pick B", fixed: true });
  assert.deepEqual(cardFillText("my answer is Postgres"), { text: "my answer is Postgres", fixed: true });
  assert.deepEqual(cardFillText("Okay."), { text: "Okay.", fixed: false });
  assert.deepEqual(cardFillText("okay, submit"), { text: "submit", fixed: true });
  // Only fillers come off before submit, and only single-letter sounds before a choice.
  assert.deepEqual(cardFillText("I will submit"), { text: "I will submit", fixed: false });
  assert.deepEqual(cardFillText("let's submit"), { text: "let's submit", fixed: false });
  assert.deepEqual(cardFillText("I pick B"), { text: "I pick B", fixed: true }, "“I pick” is a choice verb of its own");
  assert.deepEqual(cardFillText("maybe option B"), { text: "maybe option B", fixed: false });
  // A negated card command never acts on the card.
  for (const text of ["don't submit", "Don't submit yet.", "do not submit", "not option B", "don't pick B", "Yeah, never first one A",
    "no option B", "not first one B yet", "don't go with your recommendation", "don’t submit", "Don’t pick B"]) {
    assert.equal(cardFillText(text), null, text);
  }
  // Any other speech that opens with a negation is an ordinary answer.
  for (const text of ["No.", "No, not yet", "Not yet", "No, keep SQLite", "No, first we should benchmark", "No answer yet"]) {
    assert.deepEqual(cardFillText(text), { text, fixed: false }, text);
  }
  assert.deepEqual(cardFillText("Postgres because it already runs"), { text: "Postgres because it already runs", fixed: false });
});

test("with card fill on, unnamed speech fills and submits the focused plan, and a call sign still messages", async t => {
  mockCaptureClock(t);
  const { review, fill } = await form();
  await say("first one B, second one A");
  assert.equal(fill(), undefined, "card fill is off by default");
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: false }); });
  await say("Yeah. First one B, second A");
  assert.deepEqual(fill()?.selections.map(s => s.selected), [["b"], ["a"]]);
  let submitId = "";
  t.after(registry.subscribe(event => { if (event.type === "voice_form_submit") submitId = event.submitId; }));
  await say("submit");
  assert.ok(submitId, "an unnamed submit reaches the focused form");
  for (const text of ["Steve, check the build", "Steve, first one A", "Steve, submit"]) {
    await say(text, "named-" + text.length);
    await act("named-" + text.length, "send-now");
    assert.equal(queued("Steve").at(-1), text.slice("Steve, ".length), "a call sign always sends a message");
  }
  assert.deepEqual(fill()?.selections.map(s => s.selected), [["b"], ["a"]]);
  assert.equal(registry.getReview(review.id)?.status, "pending");
});

test("with card fill on, free speech for a focused plan goes to the decision model with the whole form", async t => {
  mockCaptureClock(t);
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: false }); });
  const options = ["pick", "choose", "select"].map((label, i) => ({ id: "o" + i, label }));
  const review = reviews.create("sdk:Steve", "plan-decisions", "Verbs plan", "Choose verbs", [
    { id: "verbs", question: "Which verbs?", multiSelect: true, options },
    { id: "fallback", question: "With no question open?", options: [{ id: "message", label: "Send a message" }, { id: "notice", label: "Show a notice" }] },
  ]);
  registry.voiceRouter!.openCards.connect("dashboard");
  assert.equal((await put("/api/voice/open-cards", { windowId: "dashboard", focused: true,
    cards: [{ kind: "plan", id: review.id, sessionId: review.sessionId, focused: true }] })).status, 200);
  const decide = t.mock.method(model, "decide", () => ({ rung: "job", detail: "", answers: [
    { choice: "chosen", confidence: 1 }, { choice: "not-chosen", confidence: 1 }, { choice: "chosen", confidence: 1 },
    { choice: null, confidence: 0 },
  ] }));
  await say("I'd like pick and select but not choose");
  const asked = decide.mock.calls[0]?.arguments[0];
  assert.equal(asked?.length, 4, "one question per checkbox option and one for the radio");
  assert.match(String(asked?.[0] && "prompt" in asked[0] ? asked[0].prompt : ""), /first one.*Which verbs.*"pick"/u);
  const fill = () => registry.voiceRouter!.forms.get(review.id)?.selections.map(s => [s.decisionId, s.selected]);
  assert.deepEqual(fill(), [["verbs", ["o0", "o2"]]], "the unsettled radio keeps its draft");
  // Nothing settled: a notice, and the draft stays.
  decide.mock.mockImplementation(() => ({ rung: "job", detail: "", answers: [0, 1, 2, 3].map(() => ({ choice: null, confidence: 0 })) }));
  await say("hmm let me think about that");
  assert.equal(cards.at(-1)?.reason, "question-notice");
  assert.deepEqual(fill(), [["verbs", ["o0", "o2"]]]);
});

test("a position followed by other words needs “one”, and a numeric bare position never starts a clause", async () => {
  const { formChoices } = await import("../src/server/voice/plan-forms.ts");
  const review = { decisions: [
    { id: "d1", question: "First", options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }] },
    { id: "d2", question: "Second", options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }] },
  ] } as unknown as Parameters<typeof formChoices>[0];
  const heard: string[] = [];
  const decider = { ask: async (questions: readonly { text: string }[]) => {
    heard.push(...questions.map(q => q.text));
    return { rung: "job" as const, detail: "", answers: questions.map(() => ({ choice: "b", confidence: 1 })) };
  } };
  const choose = (words: string) => formChoices(review, words, decider, null, new AbortController().signal);
  for (const words of ["first one the second option", "first one A, second is fine", "first one A 2 B"]) {
    heard.length = 0;
    const selections = await choose(words);
    assert.deepEqual(selections?.map(s => s.decisionId), ["d1"], words);
    assert.equal(heard.length, 1, words + ": one answer, read by the matcher");
    assert.equal(heard[0], words.slice("first one ".length), words);
  }
  // The accepting side of the same boundary: a spelled ordinal before badges starts a clause.
  assert.deepEqual((await choose("first one A second B"))?.map(s => [s.decisionId, s.selected]), [["d1", ["a"]], ["d2", ["b"]]]);
  assert.equal(await choose("second is fine"), null, "a bare position before words cannot start a command");
});

test("letters past a checkbox decision's options and a failed model each refuse and keep the draft", async t => {
  mockCaptureClock(t);
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: false }); });
  const review = reviews.create("sdk:Steve", "plan-decisions", "Targets plan", "Choose targets", [
    { id: "targets", question: "Which targets?", multiSelect: true, options: [{ id: "mac", label: "macOS" }, { id: "linux", label: "Linux" }] },
  ]);
  registry.voiceRouter!.openCards.connect("dashboard");
  assert.equal((await put("/api/voice/open-cards", { windowId: "dashboard", focused: true,
    cards: [{ kind: "plan", id: review.id, sessionId: review.sessionId, focused: true }] })).status, 200);
  const fill = () => registry.voiceRouter!.forms.get(review.id)?.selections.map(s => [s.decisionId, s.selected]);
  await say("first one A");
  assert.deepEqual(fill(), [["targets", ["mac"]]]);
  for (const text of ["first one A C", "Yeah. First one B C"]) {
    await say(text);
    assert.equal(cards.at(-1)?.reason, "question-notice", text);
    assert.match(cards.at(-1)?.detail ?? "", /No matching decision/, text);
    assert.deepEqual(fill(), [["targets", ["mac"]]], text + ": nothing is ticked");
  }
  const decide = t.mock.method(model, "decide", () => { throw new Error("provider failed"); });
  for (const attempt of ["exception", "exhausted ladder"]) {
    if (attempt === "exhausted ladder") decide.mock.mockImplementation(() =>
      ({ rung: "none" as const, answers: [{ choice: null, confidence: 0 }, { choice: null, confidence: 0 }], detail: "job timed out", failed: true }));
    await say("both of the desktop platforms please");
    assert.equal(decide.mock.callCount(), attempt === "exception" ? 1 : 2, attempt);
    assert.equal(cards.at(-1)?.reason, "question-notice", attempt);
    assert.match(cards.at(-1)?.detail ?? "", /No matching decision/, attempt);
    assert.deepEqual(fill(), [["targets", ["mac"]]], attempt + ": the draft is unchanged");
    assert.equal(registry.getReview(review.id)?.status, "pending");
  }
});

test("short words are labels, not badges: “first one no” picks the No option and “second it” starts no clause", async () => {
  const { formChoices } = await import("../src/server/voice/plan-forms.ts");
  const review = { decisions: [
    { id: "ship", question: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] },
    { id: "go", question: "Go or wait?", multiSelect: true, options: [{ id: "go", label: "Go" }, { id: "ok", label: "Ok" }] },
  ] } as unknown as Parameters<typeof formChoices>[0];
  const asked: string[] = [];
  const decider = { ask: async (questions: readonly { text: string }[]) => {
    asked.push(...questions.map(q => q.text));
    return { rung: "none" as const, detail: "", answers: questions.map(() => ({ choice: null, confidence: 0 })) };
  } };
  const choose = (words: string) => formChoices(review, words, decider, null, new AbortController().signal);
  assert.deepEqual((await choose("first one no"))?.map(s => [s.decisionId, s.selected]), [["ship", ["no"]]]);
  assert.deepEqual((await choose("first one No."))?.map(s => [s.decisionId, s.selected]), [["ship", ["no"]]]);
  // "go ok" is two labels on a checkbox decision, not badges GO and OK: the matcher reads it.
  asked.length = 0;
  assert.equal(await choose("second one go ok"), null);
  assert.deepEqual(asked, ["go ok", "go ok"], "the model reads the words once per checkbox option");
  assert.deepEqual((await choose("second one A B"))?.map(s => s.selected), [["go", "ok"]]);
  assert.deepEqual((await choose("first one B second it"))?.map(s => s.decisionId), undefined, "“second it” is not a clause, so decision 1 reads “B second it”");
});

test("with card fill on, a choice phrase without a position fills a one-decision plan and asks for the position on a larger one", async t => {
  mockCaptureClock(t);
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: false }); });
  const one = await form(1);
  for (const [text, option] of [["option B", "b"], ["pick A", "a"], ["option two", "b"], ["my answer is option one", "a"]] as const) {
    await say(text);
    assert.deepEqual(one.fill()?.selections.map(s => s.selected), [[option]], text);
  }
  await one.show(false);
  const two = await form(2);
  await say("option B");
  assert.equal(two.fill(), undefined, "two decisions: “option B” names neither");
  assert.equal(cards.at(-1)?.reason, "question-notice");
  assert.match(cards.at(-1)?.detail ?? "", /No matching decision\. Say its position/u);
});

test("with card fill on, the model keeps a checkbox option it is unsure of and removes only one ruled out", async t => {
  mockCaptureClock(t);
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: false }); });
  const options = ["Redis", "Memcached", "Varnish"].map((label, i) => ({ id: "o" + i, label }));
  const review = reviews.create("sdk:Steve", "plan-decisions", "Cache layers", "Choose layers", [
    { id: "layers", question: "Which layers?", multiSelect: true, options },
  ]);
  registry.voiceRouter!.openCards.connect("dashboard");
  assert.equal((await put("/api/voice/open-cards", { windowId: "dashboard", focused: true,
    cards: [{ kind: "plan", id: review.id, sessionId: review.sessionId, focused: true }] })).status, 200);
  const fill = () => registry.voiceRouter!.forms.get(review.id)?.selections.map(s => s.selected);
  await say("first one B C");
  assert.deepEqual(fill(), [["o1", "o2"]]);
  // Redis chosen, Memcached unsure, Varnish ruled out: Memcached keeps its earlier tick.
  const decide = t.mock.method(model, "decide", () => ({ rung: "job" as const, detail: "", answers: [
    { choice: "chosen", confidence: 1 }, { choice: null, confidence: 0 }, { choice: "not-chosen", confidence: 1 },
  ] }));
  await say("add Redis and drop Varnish");
  assert.equal(decide.mock.callCount(), 1);
  assert.deepEqual(fill(), [["o0", "o1"]]);
  // Only unsure options and nothing chosen: not an answer, so the draft stays.
  decide.mock.mockImplementation(() => ({ rung: "job" as const, detail: "", answers: [0, 1, 2].map(() => ({ choice: null, confidence: 0 })) }));
  await say("hmm let me think about that");
  assert.deepEqual(fill(), [["o0", "o1"]]);
});

test("with card fill on, negated or wrapped speech neither submits nor fills a focused plan", async t => {
  mockCaptureClock(t);
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: VOICE_CARD_FILL_FLAG, enabled: false }); });
  const { review, fill } = await form(2);
  await say("first one A, second one A");
  const filled = fill()?.selections.map(s => s.selected);
  assert.deepEqual(filled, [["a"], ["a"]]);
  let submits = 0;
  t.after(registry.subscribe(event => { if (event.type === "voice_form_submit") submits++; }));
  const decide = t.mock.method(model, "decide", (questions: readonly unknown[]) =>
    ({ rung: "none" as const, detail: "", answers: questions.map(() => ({ choice: null, confidence: 0 })) }));
  for (const text of ["don't submit", "Don't submit yet.", "do not submit", "I will submit", "let's submit",
    "not option B", "don't pick B", "never first one B", "no option B", "my answer is submit"]) {
    await say(text);
    assert.equal(submits, 0, text + " must not submit");
    assert.deepEqual(fill()?.selections.map(s => s.selected), filled, text + " must not change the draft");
  }
  assert.equal(decide.mock.callCount(), 3, "only the two non-negated phrases and the explicit answer reach the model, which can only fill");
  // A negation before ordinary words reaches the model too, and gets a notice when nothing is settled.
  await say("No, not yet");
  assert.equal(decide.mock.callCount(), 4);
  assert.match(cards.at(-1)?.detail ?? "", /No matching decision/);
  assert.equal(submits, 0);
  assert.equal(registry.getReview(review.id)?.status, "pending");
  await say("submit");
  assert.equal(submits, 1, "a plain submit still submits");
});

test("a repeated call sign is dropped only before a card command", async () => {
  assert.equal(withoutRepeatedCallSign("Saffron first one A B C second one A", "Saffron"), "first one A B C second one A");
  assert.equal(withoutRepeatedCallSign("Saffron, submit", "Saffron"), "submit");
  assert.equal(withoutRepeatedCallSign("Saffron option B", "Saffron"), "option B");
  assert.equal(withoutRepeatedCallSign("Release Captain, pick B", "Release Captain"), "pick B");
  assert.equal(withoutRepeatedCallSign("deploy to staging", "Deploy"), "deploy to staging");
  assert.equal(withoutRepeatedCallSign("test the build", "Test"), "test the build");
  assert.equal(withoutRepeatedCallSign("Steve check the build", "Steve"), "Steve check the build");
  assert.equal(withoutRepeatedCallSign("Steve", "Steve"), "Steve");
  // Through the router: a repeat before ordinary words is delivered as spoken.
  await say("Steve Steve check the build", "repeat-message");
  await act("repeat-message", "send-now");
  assert.equal(queued("Steve").at(-1), "Steve check the build");
});

test("one badge predicate: “first one an” is a label, “first one A” and “AA” are badges", async () => {
  const { isBadge } = await import("../src/server/voice/card-fill.ts");
  assert.deepEqual(["A", "a", "AA", "an", "as", "no", "Ab", "aa", "AAA"].map(isBadge), [true, true, true, false, false, false, false, false, false]);
  const { formChoices } = await import("../src/server/voice/plan-forms.ts");
  const review = { decisions: [{ id: "d", question: "Article?", options: [{ id: "a", label: "A" }, { id: "an", label: "An" }, { id: "the", label: "The" }] }] } as unknown as Parameters<typeof formChoices>[0];
  const decider = { ask: async () => ({ rung: "none" as const, detail: "", answers: [] }) };
  const choose = async (words: string) => (await formChoices(review, words, decider, null, new AbortController().signal))?.[0]?.selected;
  assert.deepEqual(await choose("first one an"), ["an"], "a lowercase pair is matched as the label An");
  assert.deepEqual(await choose("first one as"), undefined, "no badge AS and no label As");
  assert.deepEqual(await choose("first one B"), ["an"], "a single letter is the B badge");
});
