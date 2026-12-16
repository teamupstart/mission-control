import assert from "node:assert/strict";
import test from "node:test";
import {
  boundedSpokenAnswer, boundedSpokenLine, normalizeSpokenSymbols, speakableAnswer, SPOKEN_LENGTH_BUDGETS, SPOKEN_LINE_LIMITS,
  spokenSentenceList, spokenSentences,
} from "../src/shared/voice-announcements.ts";
import {
  effectiveAnswerLevel, inDetailCommand, parseRequestLine, REQUEST_CANDIDATES, requestLine, SPOKEN_REPLY_ANSWER_CHARS,
  SpokenReplyInputSchema, spokenAnswerLine, withRequestLine,
} from "../src/shared/voice-direct-answers.ts";
import { replyPlaybackVersion } from "../src/shared/voice-replies.ts";
import { VOICE_CONFIG_DEFAULTS, VoiceConfigPatchSchema } from "../src/shared/voice.ts";
import { SpeakDirectiveSchema, SpeechHelloSchema } from "../src/shared/voice-speech.ts";

// Spoken answer length (`voice-answer-length`, Phase 3, acceptance L1): budgets at each level, the
// abbreviation-aware counter, symbol normalization, the fallback order, "in detail" and the
// request line. Every function here is browser-safe and shared by the daemon and the dashboard.

const sentences = (count: number, words = 3) => Array.from({ length: count }, (_, i) =>
  `${["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel", "India", "Juliet", "Kilo"][i]} ${"word ".repeat(words - 1).trim()}.`).join(" ");
const words = (count: number) => (Array.from({ length: count - 1 }, () => "word").join(" ") + " end.");

test("each level's budget admits its limit and refuses one sentence or one word more", () => {
  assert.deepEqual(SPOKEN_LENGTH_BUDGETS.brief, SPOKEN_LINE_LIMITS);
  for (const [level, budget] of Object.entries(SPOKEN_LENGTH_BUDGETS) as Array<[keyof typeof SPOKEN_LENGTH_BUDGETS, { sentences: number; words: number }]>) {
    const atLimit = sentences(budget.sentences, 2);
    assert.equal(boundedSpokenAnswer(atLimit, level), atLimit, `${level}: at the sentence limit`);
    assert.equal(boundedSpokenAnswer(sentences(budget.sentences + 1, 2), level), null, `${level}: one sentence over`);
    assert.equal(boundedSpokenAnswer(words(budget.words), level), words(budget.words), `${level}: at the word limit`);
    assert.equal(boundedSpokenAnswer(words(budget.words + 1), level), null, `${level}: one word over`);
  }
  assert.deepEqual(SPOKEN_LENGTH_BUDGETS.detailed, { sentences: 5, words: 90 });
  assert.deepEqual(SPOKEN_LENGTH_BUDGETS.extended, { sentences: 10, words: 160 });
});

test("the counter does not end a sentence at an abbreviation, an initial or a dot between digits", () => {
  assert.deepEqual(spokenSentenceList("We kept the retry, e.g. CI. Then v2.3 shipped."), ["We kept the retry, e.g. CI.", "Then v2.3 shipped."]);
  assert.deepEqual(spokenSentenceList("Use the flag, i.e. the preview. It costs 1.5 seconds."), ["Use the flag, i.e. the preview.", "It costs 1.5 seconds."]);
  assert.deepEqual(spokenSentenceList("J. Smith fixed the U.S. build. Lint vs. tests, etc. all pass!"), ["J. Smith fixed the U.S. build.", "Lint vs. tests, etc. all pass!"]);
  assert.deepEqual(spokenSentenceList("Dr. Lee agreed. Is it done? Yes."), ["Dr. Lee agreed.", "Is it done?", "Yes."]);
  // The Brief counter, used whenever the preview is off, is unchanged: "e.g. CI" is two there.
  assert.equal(spokenSentences("We kept the retry, e.g. CI."), 2);
  assert.equal(spokenSentenceList("We kept the retry, e.g. CI.").length, 1);
});

test("each normalization row is spoken as words, and paths, links, code and credentials still fail", () => {
  assert.equal(normalizeSpokenSymbols("PR #2075 merged."), "PR number 2075 merged.");
  assert.equal(normalizeSpokenSymbols("Lint passed — tests did not."), "Lint passed, tests did not.");
  assert.equal(normalizeSpokenSymbols("Lint passed – tests did not."), "Lint passed, tests did not.");
  assert.equal(normalizeSpokenSymbols("Coverage is 84% now."), "Coverage is 84 percent now.");
  assert.equal(normalizeSpokenSymbols("Then it stopped… for good."), "Then it stopped. for good.");
  assert.equal(normalizeSpokenSymbols("Then it stopped... for good."), "Then it stopped. for good.");
  assert.equal(normalizeSpokenSymbols("It reports pass/fail."), "It reports pass or fail.");
  assert.equal(normalizeSpokenSymbols("Ask R&D first."), "Ask R and D first.");
  // Only where the spoken form keeps the meaning. A numeric range is not a pause, and an acronym
  // pair is a name, not a choice: both stay as written, so the sentence fails safe below.
  assert.equal(normalizeSpokenSymbols("It takes 10–20 seconds."), "It takes 10–20 seconds.");
  assert.equal(normalizeSpokenSymbols("It takes 10 — 20 seconds."), "It takes 10 — 20 seconds.");
  assert.equal(normalizeSpokenSymbols("Merged — 84 checks ran."), "Merged, 84 checks ran.", "a word beside a number is still a pause");
  assert.equal(normalizeSpokenSymbols("Ran 84 — all green."), "Ran 84, all green.");
  for (const name of ["CI/CD", "TCP/IP", "I/O", "Pass/Fail"]) assert.equal(normalizeSpokenSymbols(`The ${name} step ran.`), `The ${name} step ran.`, name);
  assert.equal(normalizeSpokenSymbols("Use and/or here."), "Use and or or here.");
  // Only recognized alternatives: an arbitrary pair of words is a path or a name, and stays.
  for (const kept of ["Use docs/readme for guidance.", "See src/app next.", "The client/api split."]) assert.equal(normalizeSpokenSymbols(kept), kept, kept);
  assert.equal(normalizeSpokenSymbols("It went fail/pass."), "It went fail or pass.");
  // A slash with another slash or a dot in the token is a path: never rewritten.
  assert.equal(normalizeSpokenSymbols("Edit src/server/db.ts now."), "Edit src/server/db.ts now.");
  assert.equal(normalizeSpokenSymbols("Open a/b.ts now."), "Open a/b.ts now.");

  const level = "detailed";
  assert.equal(speakableAnswer("PR #2075 merged — 84% of tests pass/fail fast.", level), "PR number 2075 merged, 84 percent of tests pass or fail fast.");
  for (const unsafe of [
    "See https://example.com for the log.",
    "It lives in docs.example.com now.",
    "Edit src/server/db.ts first.",
    "Run `npm test` again.",
    "The token sk-abcdef1234567890 leaked.",
    "Your password is hunter2.",
    "Call 555 123 4567 tomorrow.",
    // Left as written by normalization, so they fall back rather than say something else.
    "The CI/CD pipeline is green.",
    "It takes 10–20 seconds.",
    "Use docs/readme for guidance.",
  ]) assert.equal(speakableAnswer(`It is done. ${unsafe}`, level), null, unsafe);
});

test("a spoken answer falls back when over budget, unsafe, too long or for a Brief request; nothing is cropped", () => {
  const five = sentences(5);
  assert.equal(spokenAnswerLine(five, "detailed"), five);
  assert.equal(spokenAnswerLine(sentences(6), "detailed"), null, "over budget falls back, never cropped");
  assert.equal(spokenAnswerLine(sentences(6), "extended"), sentences(6));
  assert.equal(spokenAnswerLine(five, "brief"), null, "Brief never speaks a spoken answer");
  assert.equal(spokenAnswerLine(five, null), null, "a delivery recorded without a level reads as Brief");
  assert.equal(spokenAnswerLine("x".repeat(SPOKEN_REPLY_ANSWER_CHARS + 1), "extended"), null);
  // The brief line keeps its old filter with the preview off: a dash still makes it generic.
  assert.equal(boundedSpokenLine("Lint passed — tests did not."), "Lint passed — tests did not.");
});

test("in detail raises one message to Detailed in command position only, and never shortens Extended", () => {
  for (const text of ["In detail: what failed?", "What failed? In detail.", "Finch, in detail, what changed?", "in more detail, why?", "Why did CI fail, in detail",
    "Finch, in detail what failed?", "In detail how does the scan work?"]) {
    assert.equal(inDetailCommand(text), true, text);
  }
  for (const text of ["Explain the change in detail", "In detail the change looked fine", "What does \"in detail\" mean?", "> in detail\nwhat failed?", "```\nin detail\n```\nWhat failed?", "Tell me about it"]) {
    assert.equal(inDetailCommand(text), false, text);
  }
  assert.equal(effectiveAnswerLevel("brief", true), "detailed");
  assert.equal(effectiveAnswerLevel("brief", false), "brief");
  assert.equal(effectiveAnswerLevel("detailed", true), "detailed");
  assert.equal(effectiveAnswerLevel("extended", true), "extended");
});

test("the request line asks for a spoken answer at Detailed and Extended, and every older line still parses", () => {
  const brief = requestLine("r-1", { explicit: true });
  assert.doesNotMatch(brief, /spokenAnswer/u, "Brief asks for the takeaway only, as before");
  const detailed = requestLine("r-1", { explicit: false, level: "detailed" });
  assert.match(detailed, /spokenAnswer of up to five sentences and at most 90 words, written for listening/u);
  assert.match(detailed, /never say something succeeded unless it did/u);
  assert.match(requestLine("r-1", { explicit: false, level: "extended", covers: true }), /eight to ten sentences and at most 160 words/u);
  assert.equal(REQUEST_CANDIDATES.length, 19, "none, and both explicit values across covers (false, true, strict) and three levels");
  for (const candidate of REQUEST_CANDIDATES) {
    const delivered = withRequestLine("Finch, why did CI fail?", "r-9", candidate, true);
    assert.deepEqual(parseRequestLine(delivered)?.requestId, "r-9", JSON.stringify(candidate));
    assert.equal(parseRequestLine(delivered)?.words, "Finch, why did CI fail?");
  }
  // A line written before this phase, with no level, still parses.
  assert.equal(parseRequestLine(`Hi\n\n${requestLine("r-2", { explicit: true, covers: true })}`)?.requestId, "r-2");
});

test("the tool accepts an optional spokenAnswer and the setting defaults to Brief", () => {
  assert.equal(SpokenReplyInputSchema.safeParse({ requestId: "r-1", kind: "information", takeaway: "CI passed.", spokenAnswer: "CI passed. Lint passed." }).success, true);
  assert.equal(SpokenReplyInputSchema.safeParse({ requestId: "r-1", kind: "information" }).success, true);
  assert.equal(VOICE_CONFIG_DEFAULTS.spokenReplies.answerLength, "brief");
  assert.equal(VoiceConfigPatchSchema.safeParse({ spokenReplies: { answerLength: "extended" } }).success, true);
  assert.equal(VoiceConfigPatchSchema.safeParse({ spokenReplies: { answerLength: "longest" } }).success, false);
});

test("Play at length prefers the stored spoken answer only with the preview on and a listener that plays parts", () => {
  const stored = { takeaway: "CI passed.", spokenAnswer: "CI passed on the branch. Lint passed too. The flaky test is fixed.", spokenLevel: "detailed" };
  assert.deepEqual(replyPlaybackVersion(stored, { long: true }), { text: stored.spokenAnswer, version: "spoken-answer", level: "detailed" });
  assert.deepEqual(replyPlaybackVersion(stored), { text: "CI passed.", version: "takeaway", level: null }, "off, the brief takeaway as before");
  assert.deepEqual(replyPlaybackVersion({ ...stored, spokenAnswer: "See https://example.com." }, { long: true }),
    { text: "CI passed.", version: "takeaway", level: null }, "an unsafe stored answer falls back");
  assert.equal(replyPlaybackVersion({ takeaway: null, spokenAnswer: null }, { long: true }), null);
});

test("the listener protocol fields are optional, so an old listener and an old directive keep their shape", () => {
  assert.equal(SpeechHelloSchema.parse({ audio: true, systemVoices: [] }).audioParts, undefined);
  assert.equal(SpeechHelloSchema.parse({ audio: true, systemVoices: [], audioParts: true }).audioParts, true);
  assert.deepEqual(SpeakDirectiveSchema.parse({ id: "j", kind: "audio", durationMs: 10 }), { id: "j", kind: "audio", durationMs: 10 });
  assert.deepEqual(SpeakDirectiveSchema.parse({ id: "j", kind: "audio", durationMs: 10, part: 2, last: false }),
    { id: "j", kind: "audio", durationMs: 10, part: 2, last: false });
  assert.equal(SpeakDirectiveSchema.safeParse({ id: "j", kind: "audio", durationMs: 10, part: 0 }).success, false);
});
