import assert from "node:assert/strict";
import test from "node:test";
import {
  boundedSpokenAnswer, boundedSpokenLine, normalizeSpokenSymbols, speakableAnswer,
  SPEECH_PART_MAX_CHARS, SPEECH_PART_MAX_WORDS, SPOKEN_LENGTH_BUDGETS, SPOKEN_LINE_LIMITS,
  spokenSentenceList, spokenSentences, spokenSpeechParts, spokenWords,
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

test("spokenSpeechParts leaves short sentences intact and splits overly long single sentences into balanced clause chunks", () => {
  const short = "We kept the retry, e.g. CI. Then v2.3 shipped. Dr. Lee verified 1.5 seconds.";
  assert.deepEqual(spokenSpeechParts(short), spokenSentenceList(short));

  // Leading speaker call sign colon is never split off as a stub; prefers semicolon/comma clause boundaries.
  const callSignLong =
    "Finch: the release pipeline finished every build target cleanly after the cache warmed across all agents; " +
    "the integration suite stayed green across every worker node, while the remaining verification checks completed smoothly in under two minutes.";
  const callSignParts = spokenSpeechParts(callSignLong);
  assert.equal(callSignParts.length, 2, JSON.stringify(callSignParts));
  assert.ok(callSignParts[0]!.startsWith("Finch: ") && callSignParts[0]!.endsWith(";"), callSignParts[0]);
  assert.equal(callSignParts.join(" "), callSignLong);
  for (const part of callSignParts) {
    assert.ok(spokenWords(part) <= SPEECH_PART_MAX_WORDS, part);
    assert.ok(part.length <= SPEECH_PART_MAX_CHARS, part);
  }

  // Abbreviations like "e.g.," and numeric commas like "1,000" are never broken mid-expression.
  const withAbbreviations =
    "Dr. Lee verified the staging rollout with more than 1,000 live requests, e.g., replay checks for v2.3 across two clusters, " +
    "and confirmed the worker queue drained cleanly while every alert remained quiet throughout the entire overnight soak window.";
  const abbrParts = spokenSpeechParts(withAbbreviations);
  assert.ok(abbrParts.length >= 2, JSON.stringify(abbrParts));
  assert.ok(abbrParts.every(part => !/(?:^|\s)(?:e\.g|i\.e|dr)\.,?$/iu.test(part)), JSON.stringify(abbrParts));
  assert.ok(abbrParts.some(part => part.includes("1,000")), JSON.stringify(abbrParts));
  assert.equal(abbrParts.join(" "), withAbbreviations);

  // Long single-sentence Detailed answer splits into 3 balanced chunks, while sentence budget still counts 1 sentence.
  const long88 =
    "The background worker finished processing the entire backlog across all twelve queues without hitting any memory pressure, " +
    "and the database checkpoint completed in under two seconds after the lock cleared, " +
    "while the retry loop recovered cleanly from two transient socket resets during peak traffic, " +
    "because the new backoff window gave the upstream service enough room to drain its buffer, " +
    "so every pending notification arrived in order and the audit trail confirmed zero lost messages across the entire run before shutdown.";
  assert.equal(spokenSentenceList(long88).length, 1);
  assert.ok(spokenWords(long88) <= SPOKEN_LENGTH_BUDGETS.detailed.words);
  assert.equal(boundedSpokenAnswer(long88, "detailed"), long88, "sentence-count budget stays unaffected");
  const long88Parts = spokenSpeechParts(long88);
  assert.equal(long88Parts.length, 3, JSON.stringify(long88Parts));
  assert.equal(long88Parts.join(" "), long88);
  for (const part of long88Parts) {
    assert.ok(spokenWords(part) <= SPEECH_PART_MAX_WORDS, `too many words (${spokenWords(part)}): ${part}`);
    assert.ok(part.length <= SPEECH_PART_MAX_CHARS, `too many chars (${part.length}): ${part}`);
    assert.ok(spokenWords(part) >= 10, `avoid tiny stub (${spokenWords(part)}): ${part}`);
  }

  // Conjunction fallback when no punctuation is present.
  const conjunctionOnly =
    "The build finished cleanly across every target platform and the test suite verified each module thoroughly " +
    "because the worker cache stayed warm while the backup process synchronized all release artifacts to local disk without raising any errors.";
  const conjParts = spokenSpeechParts(conjunctionOnly);
  assert.equal(conjParts.length, 2, JSON.stringify(conjParts));
  assert.match(conjParts[1]!, /^(?:and|because|while)\b/u, JSON.stringify(conjParts));
  assert.equal(conjParts.join(" "), conjunctionOnly);

  // Pure whitespace fallback when no punctuation or conjunctions exist, and char-threshold splitting for long words.
  const plainWords = Array.from({ length: 40 }, (_, i) => `token${i + 1}`).join(" ") + ".";
  const plainParts = spokenSpeechParts(plainWords);
  assert.equal(plainParts.length, 2, JSON.stringify(plainParts));
  assert.deepEqual(plainParts.map(spokenWords), [20, 20]);
  assert.equal(plainParts.join(" "), plainWords);

  const longCharWords = Array.from({ length: 18 }, (_, i) => `acknowledgement${i + 1}`).join(" ") + ".";
  assert.ok(spokenWords(longCharWords) <= SPEECH_PART_MAX_WORDS && longCharWords.length > SPEECH_PART_MAX_CHARS);
  const charParts = spokenSpeechParts(longCharWords);
  assert.equal(charParts.length, 2, JSON.stringify(charParts));
  assert.ok(charParts.every(part => part.length <= SPEECH_PART_MAX_CHARS), JSON.stringify(charParts));
  assert.equal(charParts.join(" "), longCharWords);

  // 5-sentence Detailed answer with one long sentence stays within the 5-sentence budget while splitting to 6 parts.
  const fiveSentencesWithOneLong =
    "First sentence passed. Second sentence passed. Third sentence passed. Fourth sentence passed. " +
    "Fifth sentence ran through every integration check across the regional cluster after the backlog queue drained; " +
    "it confirmed zero regressions across all worker suites, and every build artifact uploaded cleanly before the final release deadline elapsed.";
  assert.equal(spokenSentenceList(fiveSentencesWithOneLong).length, 5);
  assert.equal(boundedSpokenAnswer(fiveSentencesWithOneLong, "detailed"), fiveSentencesWithOneLong);
  assert.equal(spokenSpeechParts(fiveSentencesWithOneLong).length, 6);
});

test("spokenSpeechParts enforces exact 35-word and 220-character split boundaries", () => {
  const at35Words = Array.from({ length: SPEECH_PART_MAX_WORDS }, () => "word").join(" ") + ".";
  assert.equal(spokenWords(at35Words), SPEECH_PART_MAX_WORDS);
  assert.ok(at35Words.length <= SPEECH_PART_MAX_CHARS);
  assert.deepEqual(spokenSpeechParts(at35Words), [at35Words], "exactly 35 words stays one part");

  const at36Words = Array.from({ length: SPEECH_PART_MAX_WORDS + 1 }, () => "word").join(" ") + ".";
  assert.equal(spokenWords(at36Words), SPEECH_PART_MAX_WORDS + 1);
  assert.ok(at36Words.length <= SPEECH_PART_MAX_CHARS);
  const split36 = spokenSpeechParts(at36Words);
  assert.equal(split36.length, 2, "36 words must split");
  assert.ok(split36.every(part => spokenWords(part) <= SPEECH_PART_MAX_WORDS), JSON.stringify(split36));
  assert.equal(split36.join(" "), at36Words);

  // 20 ten-letter words + 19 spaces + trailing period = 220 characters (<= 35 words).
  const at220Chars = Array.from({ length: 20 }, () => "abcdefghij").join(" ") + ".";
  assert.equal(at220Chars.length, SPEECH_PART_MAX_CHARS);
  assert.ok(spokenWords(at220Chars) <= SPEECH_PART_MAX_WORDS);
  assert.deepEqual(spokenSpeechParts(at220Chars), [at220Chars], "exactly 220 characters stays one part");

  const at221Chars = [...Array.from({ length: 19 }, () => "abcdefghij"), "abcdefghijk"].join(" ") + ".";
  assert.equal(at221Chars.length, SPEECH_PART_MAX_CHARS + 1);
  assert.ok(spokenWords(at221Chars) <= SPEECH_PART_MAX_WORDS);
  const split221 = spokenSpeechParts(at221Chars);
  assert.equal(split221.length, 2, "221 characters must split");
  assert.ok(split221.every(part => part.length <= SPEECH_PART_MAX_CHARS), JSON.stringify(split221));
  assert.equal(split221.join(" "), at221Chars);
});

test("spokenSpeechParts enforces the character limit for overlong single tokens and oversized leading or middle tokens", () => {
  const tokenAt220 = "a".repeat(SPEECH_PART_MAX_CHARS);
  assert.equal(boundedSpokenAnswer(tokenAt220, "detailed"), tokenAt220);
  assert.deepEqual(spokenSpeechParts(tokenAt220), [tokenAt220], "single 220-character token stays intact");

  const tokenAt221 = "a".repeat(SPEECH_PART_MAX_CHARS + 1);
  assert.equal(boundedSpokenAnswer(tokenAt221, "detailed"), tokenAt221);
  const splitSingle = spokenSpeechParts(tokenAt221);
  assert.equal(splitSingle.length, 2, JSON.stringify(splitSingle));
  assert.ok(splitSingle.every(part => part.length > 0 && part.length <= SPEECH_PART_MAX_CHARS), JSON.stringify(splitSingle));
  assert.equal(splitSingle.join(""), tokenAt221);

  // Hyphenated overlong token prefers an internal delimiter near the midpoint rather than cutting mid-word.
  const hyphenated = `${"token-".repeat(36)}final`;
  assert.equal(hyphenated.length, SPEECH_PART_MAX_CHARS + 1);
  const splitHyphenated = spokenSpeechParts(hyphenated);
  assert.equal(splitHyphenated.length, 2, JSON.stringify(splitHyphenated));
  assert.ok(splitHyphenated[0]!.endsWith("-"), splitHyphenated[0]);
  assert.ok(splitHyphenated.every(part => part.length <= SPEECH_PART_MAX_CHARS), JSON.stringify(splitHyphenated));
  assert.equal(splitHyphenated.join(""), hyphenated);

  // Exact 220-character first token in a longer sentence stays whole as Part 1.
  const exactLeading = `${tokenAt220} finished cleanly.`;
  assert.deepEqual(spokenSpeechParts(exactLeading), [tokenAt220, "finished cleanly."]);

  // Oversized first token in a longer sentence is split rather than admitted unchanged.
  const oversizedLeading = `${tokenAt221} finished cleanly after replay.`;
  const leadingParts = spokenSpeechParts(oversizedLeading);
  assert.equal(leadingParts.length, 3, JSON.stringify(leadingParts));
  assert.ok(leadingParts.every(part => part.length <= SPEECH_PART_MAX_CHARS && spokenWords(part) <= SPEECH_PART_MAX_WORDS), JSON.stringify(leadingParts));
  assert.equal(`${leadingParts[0]!}${leadingParts[1]!} ${leadingParts[2]!}`, oversizedLeading);

  // Oversized token in the middle of a longer sentence also obeys the character cap.
  const oversizedMiddle = `Summary before ${"b".repeat(225)} and after.`;
  const middleParts = spokenSpeechParts(oversizedMiddle);
  assert.equal(middleParts.length, 4, JSON.stringify(middleParts));
  assert.ok(middleParts.every(part => part.length <= SPEECH_PART_MAX_CHARS), JSON.stringify(middleParts));
  assert.equal(`${middleParts[0]!} ${middleParts[1]!}${middleParts[2]!} ${middleParts[3]!}`, oversizedMiddle);

  // Surrogate pairs are never split across character boundaries.
  const astral = "😀".repeat(11);
  const astralParts = spokenSpeechParts(astral, { maxChars: 21 });
  assert.deepEqual(astralParts, ["😀".repeat(5), "😀".repeat(6)]);
  assert.ok(astralParts.every(part => part.length <= 21), JSON.stringify(astralParts));
  assert.equal(astralParts.join(""), astral);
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
