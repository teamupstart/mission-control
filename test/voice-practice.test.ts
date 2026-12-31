import assert from "node:assert/strict";
import test from "node:test";
import { ANNOUNCED_TOURS, TOUR_DEMO_LABEL } from "../src/shared/protocol.ts";
import {
  activeReferenceName, answeringCallSign, callSignReservationRefusal, heldPracticeCallSign, isPracticeAnsweredText, isReservedCallSign, isVoicePracticeTask, VOICE_PRACTICE_CALL_SIGNS,
  VOICE_PRACTICE_LABEL, VOICE_PRACTICE_RESERVED_CALL_SIGNS, VOICE_PRACTICE_TITLES,
  voicePracticeIntent, voicePracticeRole, voicePracticeRoleOfIntent, VoicePracticeUtteranceSchema,
} from "../src/shared/voice-practice.ts";
import type { HeardEntry } from "../src/shared/voice-routing.ts";
import { asyncInputAnswer } from "../src/shared/async-input.ts";
import { wrapReviewEnvelope } from "../src/shared/review-message-envelope.ts";
import { withRequestLine } from "../src/shared/voice-direct-answers.ts";
import {
  answeredReply, asksForQuestion, practiceIdentity, PRACTICE_QUESTION, PRACTICE_QUESTION_FILED, readPracticeTurn, receiptLine, replyTo,
} from "../src/server/voice-practice/agent-script.ts";
import { tourRecipeFor, SERVER_TOURS, VOICE_PRACTICE_RECIPES } from "../src/server/tours.ts";
import {
  checkPracticeStep, currentPracticeStep, FRESH_PRACTICE_PROGRESS, isPushToTalkSequence, practiceCopy, practiceLine, practiceLines, practiceReplies,
  practiceStepBack, practiceStepForward, PRACTICE_LISTENING_MODES, PRACTICE_NO_HOTKEY,
  readPracticeProgress, settlePracticeStep,
  VOICE_PRACTICE_PROGRESS_KEY, writePracticeProgress, type PracticeObservation,
} from "../src/web/lib/voice-practice.ts";
import { VOICE_PRACTICE_STEPS } from "../src/web/tour/tours/voice-practice.ts";
import { tourStageContent } from "../src/web/tour/content.ts";
import { availableTourEntries, PREVIEW_TOURS, TOUR_ENTRIES, tourEntry } from "../src/web/tour/entries.ts";
import { tourCatalog } from "../src/web/tour/catalog.ts";
import { announcementAwaitsFlags, pendingTourAnnouncement, recordTourAnnouncements } from "../src/web/tour/startup.ts";
import { isPageTour } from "../src/web/tour/contracts.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import type { ReviewItem } from "../src/shared/types.ts";

const practiceTask = (role: "agent" | "absent", name: string, over = {}) => mkTask({
  id: `practice-${role}`, title: VOICE_PRACTICE_TITLES[role], intent: voicePracticeIntent(role, name),
  labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL], callSign: name, ...over,
});

// ---- identity ----

test("a practice task is known by its label, title and intent marker together", () => {
  const echo = practiceTask("agent", "Echo");
  assert.equal(voicePracticeRole(echo), "agent");
  assert.equal(isVoicePracticeTask(echo), true);
  assert.equal(voicePracticeRole(practiceTask("absent", "Nova")), "absent");
  assert.equal(voicePracticeRoleOfIntent(voicePracticeIntent("absent", "Nova")), "absent");
  // Borrowing one mark is ordinary work.
  assert.equal(voicePracticeRole({ ...echo, title: "Something else" }), null);
  assert.equal(voicePracticeRole({ ...echo, labels: [TOUR_DEMO_LABEL] }), null);
  assert.equal(voicePracticeRole({ ...echo, intent: "role=agent" }), null);
  assert.equal(voicePracticeRole({ ...echo, title: VOICE_PRACTICE_TITLES.absent }), null, "the title must match the role");
  // Without the tour label the daemon never treats it as its own.
  assert.equal(isVoicePracticeTask({ ...echo, labels: [VOICE_PRACTICE_LABEL] }), false);
  assert.equal(isVoicePracticeTask(null), false);
});

test("each practice agent's call sign is reserved, and only a practice agent may take one", () => {
  // One source: the names the practice start gives are the reserved names.
  assert.deepEqual(VOICE_PRACTICE_CALL_SIGNS, { agent: "Echo", absent: "Nova" });
  assert.deepEqual([...VOICE_PRACTICE_RESERVED_CALL_SIGNS], ["Echo", "Nova"]);
  for (const role of ["agent", "absent"] as const) assert.equal(isReservedCallSign(VOICE_PRACTICE_CALL_SIGNS[role]), true, role);
  assert.equal(isReservedCallSign("  eCHO "), true, "compared as the roster compares names");
  assert.equal(isReservedCallSign("Echo Base"), false);
  assert.equal(isReservedCallSign("Marlowe"), false);
  const ordinary = mkTask({ id: "ordinary", title: "Fix the parser" });
  assert.match(callSignReservationRefusal(ordinary, "Echo") ?? "", /^Echo is reserved for the voice practice agents/);
  assert.equal(callSignReservationRefusal(ordinary, "Marlowe"), null);
  assert.equal(callSignReservationRefusal(ordinary, null), null, "taking a name off is never refused");
  assert.equal(callSignReservationRefusal(practiceTask("agent", "Echo"), "Echo"), null);
  assert.equal(callSignReservationRefusal(practiceTask("absent", "Nova"), "Echo"), null, "either role may take either practice name");
  assert.equal(isReservedCallSign("Pixel"), false, "only the two practice names are reserved");
  // Borrowing the practice label alone is not enough.
  assert.notEqual(callSignReservationRefusal({ ...ordinary, labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL] }, "Echo"), null);
  // A resident's reference name saved before the reservation names nothing.
  assert.equal(activeReferenceName(" Echo "), null);
  assert.equal(activeReferenceName(" Scout "), "Scout");
  assert.equal(activeReferenceName("  "), null);
});

test("the shared task reservation keeps Inbox out of the roster and out of practice-name replacement", () => {
  const ordinary = mkTask({ callSign: "Inbox" });
  assert.match(callSignReservationRefusal(ordinary, ordinary.callSign) ?? "", /^Inbox is reserved for the voice command/);
  assert.match(callSignReservationRefusal(practiceTask("agent", "Echo"), "Inbox") ?? "", /^Inbox is reserved for the voice command/);
  assert.equal(answeringCallSign(ordinary), null);
  assert.equal(heldPracticeCallSign(ordinary), null);
  assert.equal(isReservedCallSign("Inbox"), false);
});

test("a typed practice line is one trimmed line of at most 500 characters", () => {
  assert.equal(VoicePracticeUtteranceSchema.parse({ text: "  Echo, hello " }).text, "Echo, hello");
  assert.equal(VoicePracticeUtteranceSchema.safeParse({ text: "   " }).success, false);
  assert.equal(VoicePracticeUtteranceSchema.safeParse({ text: "x".repeat(501) }).success, false);
  assert.equal(VoicePracticeUtteranceSchema.safeParse({ text: "hi", extra: 1 }).success, false);
});

test("the server's practice recipes identify only their own role's task", () => {
  const tour = SERVER_TOURS["voice-practice"]!;
  assert.equal(tourRecipeFor(tour, practiceTask("agent", "Echo")), VOICE_PRACTICE_RECIPES.agent);
  assert.equal(tourRecipeFor(tour, practiceTask("absent", "Nova")), VOICE_PRACTICE_RECIPES.absent);
  assert.equal(tourRecipeFor(tour, mkTask({ labels: [TOUR_DEMO_LABEL] })), null);
  for (const recipe of Object.values(VOICE_PRACTICE_RECIPES)) {
    assert.equal(recipe.create.kind, "chat");
    assert.equal(recipe.create.backlog, false, "a practice agent launches as it is created");
    assert.deepEqual(recipe.create.labels, [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL]);
  }
});

// ---- the scripted agent ----

test("the scripted agent reads its role and name from the intent it was launched with", () => {
  assert.deepEqual(practiceIdentity(voicePracticeIntent("agent", "Pixel")), { role: "agent", name: "Pixel" });
  assert.deepEqual(practiceIdentity(`preamble\n\n${voicePracticeIntent("absent", "Vega")}`), { role: "absent", name: "Vega" });
  assert.equal(practiceIdentity("an ordinary prompt"), null);
});

test("a spoken turn is read as the operator's words, its request id and whether it answers a question", () => {
  const spoken = withRequestLine("what time is it on the moon?\n\nYour open questions: none", "voice:abc", { explicit: true });
  assert.deepEqual(readPracticeTurn(spoken), { words: "what time is it on the moon?", requestId: "voice:abc", answer: false });
  assert.deepEqual(readPracticeTurn("hello"), { words: "hello", requestId: null, answer: false });
  const review = {
    id: "r1", createdAt: Date.now(), body: "This is a practice question.", title: "Which colour?", meanwhile: "",
    status: "approved", kind: "input", response: "Answered:\nWhich colour should the practice button be?\n→ Blue",
  } as unknown as ReviewItem;
  const answer = readPracticeTurn(asyncInputAnswer(review));
  assert.equal(answer.answer, true);
  assert.equal(answeredReply(answer.words), "Thanks, you picked Blue.");
  // As the outbox delivers it: under the review envelope's marker line.
  const id = "43d75648-8c94-46e7-a3bf-1c4200c934ba";
  const delivered = readPracticeTurn(wrapReviewEnvelope("answer", [id], asyncInputAnswer(review)));
  assert.equal(delivered.answer, true);
  assert.doesNotMatch(delivered.words, /mission-control:answer/);
  assert.equal(answeredReply(delivered.words), "Thanks, you picked Blue.");
});

test("the scripted agent answers questions, asks when asked, and appends the receipt it is given", () => {
  assert.equal(asksForQuestion("ask me a question"), true);
  assert.equal(asksForQuestion("check the build"), false);
  assert.match(replyTo("what time is it on the moon?").takeaway, /forty-two/);
  assert.deepEqual(replyTo("check the build"), { written: "I heard: \"check the build\"", takeaway: "I heard: check the build" });
  // The answer's question text comes before `Answered:`; only the selection decides.
  assert.equal(answeredReply("Question: Red or Blue?\n\nAnswered:\n→ Red"), "Thanks, you picked Red.");
  assert.equal(answeredReply("no selection"), "Thanks, I got your answer.");
  assert.equal(receiptLine("Done. After the complete written answer, add a blank line and this final line: [mission-control:final receipt=x]"),
    "[mission-control:final receipt=x]");
  assert.equal(receiptLine("Recorded."), null);
});

// ---- progress ----

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
}

test("progress resumes at the first step neither passed nor skipped, and reset clears it", () => {
  const storage = memoryStorage();
  assert.deepEqual(readPracticeProgress(storage), FRESH_PRACTICE_PROGRESS);
  assert.equal(currentPracticeStep(FRESH_PRACTICE_PROGRESS), "address");
  let progress = settlePracticeStep(FRESH_PRACTICE_PROGRESS, "address", "passed");
  progress = settlePracticeStep(progress, "cancel", "skipped");
  writePracticeProgress(storage, progress);
  const read = readPracticeProgress(storage);
  assert.deepEqual(read, { passed: ["address"], skipped: ["cancel"], finished: false });
  assert.equal(currentPracticeStep(read), "focus");
  // Passing a skipped step takes it off the skipped list; skipping a passed one changes nothing.
  assert.deepEqual(settlePracticeStep(read, "cancel", "passed").skipped, []);
  assert.equal(settlePracticeStep(read, "address", "skipped"), read);
  writePracticeProgress(storage, FRESH_PRACTICE_PROGRESS);
  assert.equal(storage.getItem(VOICE_PRACTICE_PROGRESS_KEY), null, "a fresh start leaves nothing saved");
  // Anything unreadable is a fresh start, and unknown step ids are dropped.
  storage.setItem(VOICE_PRACTICE_PROGRESS_KEY, "{not json");
  assert.deepEqual(readPracticeProgress(storage), FRESH_PRACTICE_PROGRESS);
  storage.setItem(VOICE_PRACTICE_PROGRESS_KEY, JSON.stringify({ passed: ["address", "warp"], skipped: "no", finished: true }));
  assert.deepEqual(readPracticeProgress(storage), { passed: ["address"], skipped: [], finished: true });
  const all = VOICE_PRACTICE_STEPS.reduce((at, step) => settlePracticeStep(at, step, "passed"), FRESH_PRACTICE_PROGRESS);
  assert.equal(currentPracticeStep(all), null);
});

// ---- step checks ----

const AGENT = "task-echo";
const ABSENT = "task-nova";
let sequence = 0;
function heard(over: Partial<HeardEntry>): HeardEntry {
  sequence += 1;
  return { id: `h${sequence}`, time: 100, text: "", outcome: "ignored", rule: "no-name", matchedName: null, pauseMs: null, detail: "", ...over };
}
const toEcho = (over: Partial<HeardEntry> = {}) => heard({ matchedKey: `task:${AGENT}`, matchedName: "Echo", rule: "exact", outcome: "sent", ...over });
const observe = (entries: HeardEntry[], over: Partial<PracticeObservation> = {}): PracticeObservation => ({
  since: 50, heard: entries, agentTaskId: AGENT, absentTaskId: ABSENT, focusedAt: null, draftSentAt: null, replies: [], answeredAt: null, ...over,
});

test("address passes once a message to the practice agent is delivered, not while it counts down", () => {
  assert.deepEqual(checkPracticeStep("address", observe([toEcho({ outcome: "pending" })])),
    { passed: false, miss: null, misses: 0, waiting: "The card is counting down." });
  assert.equal(checkPracticeStep("address", observe([toEcho()])).passed, true);
  // Heard before the step opened does not count.
  assert.equal(checkPracticeStep("address", observe([toEcho({ time: 10 })])).passed, false);
  const miss = heard({ text: "Eco, hello", outcome: "ignored", rule: "no-name" });
  const check = checkPracticeStep("address", observe([miss]));
  assert.equal(check.passed, false);
  assert.equal(!check.passed && check.miss, miss);
});

test("cancel needs a spoken cancel and a cancelled message to the agent", () => {
  assert.equal(checkPracticeStep("cancel", observe([toEcho({ outcome: "cancelled" })])).passed, false);
  assert.equal(checkPracticeStep("cancel", observe([
    heard({ rule: "cancel", outcome: "control" }), toEcho({ outcome: "cancelled" }),
  ])).passed, true);
  const late = checkPracticeStep("cancel", observe([toEcho()]));
  assert.match(!late.passed ? late.waiting ?? "" : "", /sent before the cancel/);
});

test("when capture is unavailable the cancel and focus prompts ask for typed input", () => {
  const countdown = checkPracticeStep("cancel", observe([toEcho({ outcome: "pending" })]), "typing");
  assert.equal(countdown.passed ? null : countdown.waiting, "Now type cancel.");
  const late = checkPracticeStep("cancel", observe([toEcho()]), "typing");
  assert.match(late.passed ? "" : late.waiting ?? "", /type cancel/);
  const draft = checkPracticeStep("focus", observe([], { focusedAt: 60 }), "typing");
  assert.match(draft.passed ? "" : draft.waiting ?? "", /Type a short draft/);
});

test("focus passes when the practice box took a voice focus and a draft was sent from it afterwards", () => {
  assert.equal(checkPracticeStep("focus", observe([], { focusedAt: 60 })).passed, false);
  assert.equal(checkPracticeStep("focus", observe([], { focusedAt: 60, draftSentAt: 55 })).passed, false);
  assert.equal(checkPracticeStep("focus", observe([], { focusedAt: 60, draftSentAt: 70 })).passed, true);
  assert.equal(checkPracticeStep("focus", observe([], { focusedAt: 40, draftSentAt: 70 })).passed, false, "a focus before the step");
  // Once the box has the caret, the page says how to send the draft: Enter, or the Send button.
  const focused = checkPracticeStep("focus", observe([], { focusedAt: 60 }));
  assert.equal(focused.passed ? null : focused.waiting, "The box has the caret. Speak a short draft, then press Enter or choose Send.");
  const unfocused = checkPracticeStep("focus", observe([]));
  assert.equal(unfocused.passed ? "passed" : unfocused.waiting, null, "nothing to say before the box has the caret");
});

test("reply waits for the agent's written answer to the delivered question", () => {
  const asked = toEcho({ time: 100 });
  assert.equal(checkPracticeStep("reply", observe([asked], { replies: [{ at: 90, answering: 80 }] })).passed, false);
  assert.equal(checkPracticeStep("reply", observe([asked], { replies: [{ at: 120, answering: 105 }] })).passed, true);
  // The focus step's draft answered late, after the question was asked: not this step's answer.
  assert.equal(checkPracticeStep("reply", observe([asked], { replies: [{ at: 130, answering: 70 }] })).passed, false);
});

test("each written reply is tied to the user turn just before it", () => {
  // The question is captured at 125 while the draft's turn still runs; it is delivered (135) only
  // once that turn has ended, so the late answer to the draft answers the draft.
  const messages = [
    { role: "assistant" as const, ts: 105, text: "Hello." },
    { role: "user" as const, ts: 110, text: "a short draft" },
    { role: "assistant" as const, ts: 130, text: "Thanks for the draft." },
    { role: "assistant" as const, ts: 131, text: "" },
    { role: "user" as const, ts: 135, text: "what time is it on the moon? Answer aloud." },
    { role: "assistant" as const, ts: 140, text: "Noon, more or less." },
  ];
  const replies = practiceReplies(messages, (m) => m.role === "assistant" && m.text !== "");
  assert.deepEqual(replies, [{ at: 105, answering: null }, { at: 130, answering: 110 }, { at: 140, answering: 135 }]);
  const asked = toEcho({ time: 125 });
  assert.equal(checkPracticeStep("reply", observe([asked], { replies: replies.slice(0, 2) })).passed, false);
  assert.equal(checkPracticeStep("reply", observe([asked], { replies })).passed, true);
});

test("resend passes on a delivered resend to the agent after the absent agent missed it", () => {
  const lost = heard({ matchedKey: `task:${ABSENT}`, matchedName: "Nova", rule: "exact", outcome: "not-running" });
  const waiting = checkPracticeStep("resend", observe([lost]));
  assert.deepEqual(waiting, { passed: false, miss: null, misses: 0, waiting: "Nobody received that. Now send it on." },
    "the lost message is the step's own first half, not a miss");
  const resent = toEcho({ rule: "resend", resendOf: { id: lost.id, heardAt: lost.time, words: "check the build" } });
  assert.equal(checkPracticeStep("resend", observe([resent, lost])).passed, true);
  // Anywhere else, a message to the absent agent is a miss.
  const elsewhere = checkPracticeStep("address", observe([lost]));
  assert.equal(!elsewhere.passed && elsewhere.misses, 1);
});

test("separator passes when one capture delivered two parts to the agent", () => {
  const one = toEcho({ id: "cap:1" });
  const two = toEcho({ id: "cap:2" });
  assert.equal(checkPracticeStep("separator", observe([one])).passed, false);
  assert.equal(checkPracticeStep("separator", observe([toEcho({ id: "a:1" }), toEcho({ id: "b:2" })])).passed, false);
  assert.equal(checkPracticeStep("separator", observe([two, one])).passed, true);
});

test("question passes once the agent thanks the operator for the answer, however it was given", () => {
  const asked = toEcho({ text: "Echo, ask me a question" });
  const waiting = (observation: PracticeObservation) => { const check = checkPracticeStep("question", observation); return !check.passed ? check.waiting : "passed"; };
  assert.match(waiting(observe([asked])) ?? "", /opens in the inbox/);
  assert.equal(checkPracticeStep("question", observe([toEcho({ rule: "voice-answer", outcome: "pending" })])).passed, false);
  // A bare "option B" matches no agent in Recently heard: it was the stuck step. The answer is sent; the thanks passes it.
  const bare = heard({ text: "option B", rule: "voice-answer", outcome: "sent", matchedName: null });
  assert.equal(waiting(observe([bare, asked])), "Answer sent. Waiting for the agent.");
  assert.equal(checkPracticeStep("question", observe([bare, asked], { answeredAt: 120 })).passed, true);
  // An answer submitted in the inbox is never heard at all; the thanks alone passes it.
  assert.equal(checkPracticeStep("question", observe([asked], { answeredAt: 120 })).passed, true);
  // A thanks from before the step opened (Back, then return) does not.
  assert.equal(checkPracticeStep("question", observe([asked], { answeredAt: 10 })).passed, false);
});

test("the page knows the agent's thanks for an answer, and the question hints the words to say", () => {
  assert.equal(isPracticeAnsweredText(answeredReply("Answered:\n→ Blue")), true);
  assert.equal(isPracticeAnsweredText(answeredReply("no selection")), true);
  assert.equal(isPracticeAnsweredText(replyTo("option B").written), false);
  assert.equal(isPracticeAnsweredText(PRACTICE_QUESTION_FILED), false);
  // The words the step says, and none of the agent's name: the inbox has the question selected.
  assert.match(PRACTICE_QUESTION.context, /say "option B"/);
  assert.doesNotMatch(PRACTICE_QUESTION.context, /agent's name/);
  const then = tourStageContent("voice-practice", "question").details!.map((line) => line.description);
  assert.deepEqual(then, ["{agent}, ask me a question", "option B"]);
});

test("Next and Back move through every step without its completion signal, and keep progress sensible", () => {
  let progress = FRESH_PRACTICE_PROGRESS;
  let step: (typeof VOICE_PRACTICE_STEPS)[number] = VOICE_PRACTICE_STEPS[0];
  assert.equal(practiceStepBack(step), null, "the first step has no Back");
  const visited: string[] = [step];
  for (;;) {
    const forward = practiceStepForward(progress, step);
    if (!forward) break;
    progress = forward.progress;
    step = forward.step;
    visited.push(step);
  }
  assert.deepEqual(visited, [...VOICE_PRACTICE_STEPS], "Next reaches every step, in order");
  assert.equal(step, "settings", "only Finish leaves the last step");
  // Every step left without passing is skipped; the last one is still open for Finish.
  assert.deepEqual(progress, { passed: [], skipped: VOICE_PRACTICE_STEPS.slice(0, -1), finished: false });
  assert.equal(currentPracticeStep(progress), "settings");
  const back: string[] = [step];
  for (let at = practiceStepBack(step); at; at = practiceStepBack(at)) back.push(at);
  assert.deepEqual(back, [...VOICE_PRACTICE_STEPS].reverse(), "Back reaches every step, in order");
  // A passed step stays passed when Next leaves it again, and passing a skipped one takes it off the skipped list.
  const passed = settlePracticeStep(progress, "cancel", "passed");
  assert.deepEqual(passed.skipped.includes("cancel"), false);
  assert.equal(practiceStepForward(passed, "cancel")!.progress, passed);
  assert.deepEqual(practiceStepForward(passed, "cancel")!.step, "focus");
});

test("Recently heard and the closing step pass only on the operator's say-so", () => {
  for (const step of ["heard", "settings"] as const) assert.equal(checkPracticeStep(step, observe([toEcho()])).passed, false);
});

test("misses count what went nowhere or to someone else, never the step's own progress", () => {
  const entries = [
    heard({ outcome: "ignored" }), heard({ outcome: "unsure", rule: "phonetic" }),
    heard({ matchedKey: "task:someone-real", matchedName: "Steve", outcome: "sent" }), toEcho({ outcome: "pending" }),
  ];
  const check = checkPracticeStep("address", observe(entries));
  assert.equal(!check.passed && check.misses, 3);
});

// ---- copy and tour registration ----

test("every practice step has authored copy, and placeholders fill in with this run's names", () => {
  for (const step of VOICE_PRACTICE_STEPS) assert.ok(tourStageContent("voice-practice", step).title, step);
  const names = { agent: "Pixel", absent: "Vega", separator: "pineapple" };
  const separator = tourStageContent("voice-practice", "separator").details![0]!.description;
  assert.equal(practiceCopy(separator, names), "Pixel, one, pineapple, Pixel, two");
  assert.equal(practiceCopy("{agent} and {absent} and {unknown}", names), "Pixel and Vega and {unknown}");
  assert.equal(practiceCopy("Hold {hotkey} and say", names, "⌘^⌥V"), "Hold ⌘^⌥V and say");
  assert.equal(practiceCopy("Release {hotkey}", names), `Release ${PRACTICE_NO_HOTKEY}`, "no key bound yet");
});

test("voice practice is a page tour, listed only while voice is on", () => {
  assert.equal(isPageTour("voice-practice"), true);
  assert.equal(isPageTour("residents"), false);
  assert.deepEqual(tourEntry("voice-practice").entryRoute, { page: "voice-practice" });
  const off = availableTourEntries({ voice: false }).map((entry) => entry.id);
  const on = availableTourEntries({ voice: true }).map((entry) => entry.id);
  assert.equal(off.includes("voice-practice"), false);
  assert.deepEqual(on, TOUR_ENTRIES.map((entry) => entry.id));
  assert.equal(tourCatalog(availableTourEntries({ voice: true })).find((entry) => entry.id === "voice-practice")?.stopCount,
    VOICE_PRACTICE_STEPS.length);
});

test("the login picker announces voice practice, and keeps it owed while voice is off", () => {
  assert.ok((ANNOUNCED_TOURS as readonly string[]).includes("voice-practice"));
  const on = availableTourEntries({ voice: true }).map((entry) => entry.id);
  const off = availableTourEntries({ voice: false }).map((entry) => entry.id);
  // The newest announcement wins.
  assert.equal(pendingTourAnnouncement([], on), "voice-practice");
  assert.equal(pendingTourAnnouncement(["voice-practice"], on), "residents");
  // With voice off the picker announces residents and records only what it could show.
  assert.equal(pendingTourAnnouncement([], off), "residents");
  const recorded = recordTourAnnouncements([], off);
  assert.deepEqual(recorded, ["residents"]);
  assert.equal(pendingTourAnnouncement(recorded, on), "voice-practice", "turning voice on later still announces it");
  assert.equal(pendingTourAnnouncement(recordTourAnnouncements(recorded, on), on), null);
});

test("the startup picker waits for saved flags while a gated announcement is owed", () => {
  assert.deepEqual(PREVIEW_TOURS, ["voice-practice"]);
  assert.equal(announcementAwaitsFlags([], PREVIEW_TOURS), true, "Voice can change which of two tours is featured");
  assert.equal(announcementAwaitsFlags(["residents"], PREVIEW_TOURS), true, "Voice can change whether the picker opens");
  assert.equal(announcementAwaitsFlags(["voice-practice"], PREVIEW_TOURS), false, "only residents is owed");
  assert.equal(announcementAwaitsFlags([...ANNOUNCED_TOURS], PREVIEW_TOURS), false, "a fresh profile owes nothing");
});

test("every practice line says what it is, and a mode names a listening mode, so the page never reads the wording", () => {
  for (const step of VOICE_PRACTICE_STEPS) {
    for (const line of tourStageContent("voice-practice", step).details ?? []) {
      assert.ok(line.kind === "speech" || line.kind === "action", `${step}: "${line.label}" needs a kind`);
      if (line.mode !== undefined) {
        assert.ok((PRACTICE_LISTENING_MODES as readonly string[]).includes(line.mode), `${step}: unknown mode ${line.mode}`);
      }
    }
  }
});

test("the cancel step's list follows the listening mode: one breath in Always-on, one press per phrase in Push-to-talk", () => {
  const { details } = tourStageContent("voice-practice", "cancel");
  const alwaysOn = practiceLines(details, "always-on");
  assert.deepEqual(alwaysOn.map((line) => [line.label, line.kind]), [["Say", "speech"], ["Then say", "speech"]]);
  assert.equal(isPushToTalkSequence(alwaysOn), false);
  const pushToTalk = practiceLines(details, "push-to-talk");
  assert.deepEqual(pushToTalk.map((line) => [line.label, line.description, line.kind]), [
    ["Hold {hotkey} and say", "{agent}, test", "speech"],
    ["Release", "{hotkey}", "action"],
    ["Press {hotkey} again and say", "cancel", "speech"],
    ["Release it", "before the card sends", "action"],
  ]);
  assert.equal(isPushToTalkSequence(pushToTalk), true);
  // A step written for both modes shows the same lines in each.
  const focus = tourStageContent("voice-practice", "focus").details;
  assert.deepEqual(practiceLines(focus, "push-to-talk"), practiceLines(focus, "always-on"));
  assert.equal(practiceLines(focus, "always-on").at(-1)!.kind, "action", "sending is something to do, not to say");
});

test("the copy marks every line that needs the wake word, and the page adds it only there", () => {
  const names = { agent: "Echo", absent: "Nova", separator: "bagel" };
  const lines = (mode: "always-on" | "push-to-talk", wakeWord?: string, typed = false) => VOICE_PRACTICE_STEPS.flatMap(step =>
    practiceLines(tourStageContent("voice-practice", step).details, mode).filter(line => line.kind === "speech")
      .map(line => practiceLine(line, names, { wakeWord, typed })));
  assert.deepEqual(lines("always-on", "Houston"), [
    "Houston, Echo, hello", "Houston, Echo, test", "cancel", "focus Echo", "Houston, any short draft",
    "Houston, Echo, what time is it on the moon? Answer aloud.", "Houston, Nova, check the build", "Houston, send that to Echo",
    "Houston, Echo, one, bagel, Echo, two", "Houston, Echo, ask me a question", "option B",
  ]);
  assert.ok(lines("always-on", "Houston", true).includes("any short draft"), "a draft typed into the box by hand needs no word");
  for (const mode of ["always-on", "push-to-talk"] as const) {
    assert.ok(lines(mode).every(line => !line.includes("Houston")), `${mode} without a wake word reads as it did`);
  }
  const cancel = practiceLines(tourStageContent("voice-practice", "cancel").details, "push-to-talk");
  assert.ok(cancel.every(line => line.wake === undefined), "lines written for Push-to-talk never need it");
});

test("once the practice box has the caret, the page says to start the draft with the wake word", () => {
  const focused = checkPracticeStep("focus", observe([], { focusedAt: 60 }), "speech", "Houston");
  assert.equal(focused.passed ? null : focused.waiting, "The box has the caret. Say “Houston” and a short draft, then press Enter or choose Send.");
  const typing = checkPracticeStep("focus", observe([], { focusedAt: 60 }), "typing", "Houston");
  assert.equal(typing.passed ? null : typing.waiting, "The box has the caret. Type a short draft, then press Enter or choose Send.");
});
