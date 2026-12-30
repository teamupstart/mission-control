import assert from "node:assert/strict";
import test from "node:test";
import { voiceForms } from "../src/shared/voice-form-targets.ts";
import {
  matchWakeWord, nothingAfterWakeWord, VOICE_WAKE_WORD_DEFAULT, WakeWordSchema, wakeWordChangeProblem, wakeWordProblem, wakeWordWarning,
  withoutOpeningWakeWord,
} from "../src/shared/voice-wake-word.ts";

const match = (text: string, word = "Houston") => {
  const { kind, ...rest } = matchWakeWord(text, [], word);
  return kind === "none" ? "none" : `${kind}: ${(rest as { text: string }).text}`;
};
const timed = (text: string) => text.split(" ").map((word, index) => ({ text: word, startMs: index * 100, endMs: index * 100 + 80 }));

test("the wake word is heard as the first, second or third word, and not the fourth", () => {
  assert.equal(match("Houston, Steve, check the build"), "heard: Steve, check the build");
  assert.equal(match("Okay, Houston, Steve, check the build"), "heard: Steve, check the build");
  assert.equal(match("Um, okay, Houston, Steve, check the build"), "heard: Steve, check the build");
  assert.equal(match("So um okay Houston, Steve, check the build"), "none");
  assert.equal(match("We were talking about lunch. Houston, Steve, check the build"), "none");
  assert.equal(match(""), "none");
});

test("a word that sounds the same counts, and one that only starts alike does not", () => {
  for (const heard of ["HOUSTON", "houston", "Hewston", "Huston", "Hughston"]) {
    assert.equal(match(`${heard}, Steve, stop`), "heard: Steve, stop", heard);
  }
  for (const heard of ["History", "Host", "Hosting", "Boston", "Steve"]) assert.equal(match(`${heard}, Steve, stop`), "none", heard);
  assert.equal(match("Zoe, stop", "Zoë"), "heard: stop");
});

test("one letter away is a near miss, and a match anywhere in the window comes first", () => {
  assert.equal(match("Youston, Steve, check the build"), "near: Steve, check the build");
  assert.equal(match("Mouton, Steve, check the build"), "none", "two letters differ");
  assert.equal(match("Houstons Steve"), "near: Steve");
  assert.equal(match("Mouston, Houston, Steve, stop"), "heard: Steve, stop");
});

test("talk about the wake word is not the wake word", () => {
  for (const text of ["Houston's weather is bad", "Houston’s, Steve", "Tell Houston, Steve is late", "I told Houston"]) {
    assert.equal(match(text), "none", text);
  }
  assert.equal(match("Tell me. Houston, Steve, stop"), "heard: Steve, stop", "a sentence mark ends the relay");
});

test("punctuation after the word is dropped, and a quote that opens the next word is kept", () => {
  assert.equal(match("Houston. Steve, stop"), "heard: Steve, stop");
  assert.equal(match("Houston... Steve"), "heard: Steve");
  assert.equal(match("Houston — Steve"), "heard: Steve");
  assert.equal(match("“Houston,” Steve, stop"), "heard: Steve, stop");
  assert.equal(match("\"Houston,\" Steve, stop"), "heard: Steve, stop");
  assert.equal(match("Houston, \"Steve\" is a name"), "heard: \"Steve\" is a name");
  assert.equal(match("Houston, “Steve” is a name"), "heard: “Steve” is a name");
  assert.equal(match("Houston"), "heard: ");
  assert.equal(match("Houston."), "heard: ");
});

test("timings follow the text, or are dropped when they do not spell it", () => {
  const heard = matchWakeWord("Um, Houston, Steve, stop", timed("Um, Houston, Steve, stop"), "Houston");
  assert.deepEqual(heard, { kind: "heard", text: "Steve, stop", words: [
    { text: "Steve,", startMs: 200, endMs: 280 }, { text: "stop", startMs: 300, endMs: 380 },
  ] });
  const comma = [{ text: "Houston", startMs: 0, endMs: 1 }, { text: ",", startMs: 1, endMs: 2 }, { text: "Steve", startMs: 2, endMs: 3 }];
  const split = matchWakeWord("Houston, Steve", comma, "Houston");
  assert.deepEqual(split.kind === "heard" && split.words, [comma[2]]);
  const wrong = matchWakeWord("Houston, Steve, stop", timed("Houston, Steve"), "Houston");
  assert.deepEqual(wrong.kind === "heard" && wrong.words, []);
});

test("a changed wake word replaces Houston", () => {
  assert.equal(match("Computer, Steve, stop", "Computer"), "heard: Steve, stop");
  assert.equal(match("Houston, Steve, stop", "Computer"), "none");
  assert.equal(match("7, Steve, stop", "7"), "heard: Steve, stop", "a word with no sound key matches by spelling");
  assert.equal(match("8, Steve, stop", "7"), "near: Steve, stop");
});

test("a later message loses only a wake word that opens it", () => {
  assert.equal(withoutOpeningWakeWord("Houston, Carol, report status", [], "Houston")?.text, "Carol, report status");
  assert.equal(withoutOpeningWakeWord("um, Houston, Carol", [], "Houston")?.text, "Carol");
  for (const text of ["Carol, Houston is down", "Houston's down", "um", ""]) assert.equal(withoutOpeningWakeWord(text, [], "Houston"), null, text);
});

test("nothing after the word is silence, hesitation or the word again", () => {
  for (const text of ["", "um", "Um, hmm.", "Houston", "Houston, um"]) assert.equal(nothingAfterWakeWord(text, "Houston"), true, text);
  for (const text of ["Steve", "hello", "um, Steve"]) assert.equal(nothingAfterWakeWord(text, "Houston"), false, text);
});

const refused = (word: string, separator = "bagel", names: string[] = []) => wakeWordProblem(word, { separator, names }) !== null;

test("a word that already means something, or sounds like it, is refused", () => {
  for (const word of ["Houston", "Computer", "Jarvis", "Mission", "Café"]) assert.equal(refused(word), false, word);
  for (const word of ["", "two words", "Houston!", "x".repeat(33)]) assert.equal(refused(word), true, word);
  for (const word of ["cancel", "Stop", "reply", "submit", "send", "forward", "focus", "switch", "swap", "Inbox", "dispatch", "settings",
    "talk", "okay", "um", "hey", "Fox", "Ripley", "Sandy", "Houston's", "HOUSTON'S", "Houston’S"]) {
    assert.equal(refused(word), true, word);
    assert.equal(WakeWordSchema.safeParse(word).success, false, `${word} cannot be stored`);
  }
  assert.equal(refused("Bagel"), true);
  assert.equal(refused("Baygel"), true, "sounds like the separator word");
  assert.equal(refused("Steve", "bagel", ["Steve"]), true);
  assert.equal(refused("Hewston", "bagel", ["Houston"]), true);
  assert.equal(refused("Release", "bagel", ["Release Captain"]), true, "speech to it starts with the wake word");
  assert.equal(refused("Echo"), true, "a practice agent's name");
  assert.equal(refused("Steven", "bagel", ["Steve"]), false, "one sound apart");
  assert.equal(WakeWordSchema.safeParse(VOICE_WAKE_WORD_DEFAULT).success, true);
});

test("every word that opens a form or page is refused", () => {
  const keywords = ["dispatch", "inbox", "settings", "achievements"];
  for (const word of keywords) {
    assert.ok(voiceForms.match(word), `${word} still opens something`);
    assert.equal(refused(word), true, word);
  }
});

test("a change is refused for a clash it makes, and an unrelated one never is", () => {
  const clash = { wakeWord: "Houston", wakeWordRequired: true, separatorWord: "Hewston" };
  assert.equal(wakeWordChangeProblem(clash, {}, ["Houston"]), null);
  assert.equal(wakeWordChangeProblem(clash, { wakeWordRequired: false }, ["Houston"]), null);
  assert.equal(wakeWordChangeProblem(clash, { wakeWordRequired: true }, ["Houston"]), null, "already on");
  assert.match(wakeWordChangeProblem(clash, { wakeWord: "Houston" }, []) ?? "", /separator word/);
  const off = { wakeWord: "Houston", wakeWordRequired: false, separatorWord: "bagel" };
  assert.equal(wakeWordChangeProblem(off, { separatorWord: "Hewston" }, []), null, "the word is not needed");
  assert.match(wakeWordChangeProblem(off, { wakeWordRequired: true }, ["Huston"]) ?? "", /agent name “Huston”/);
  assert.match(wakeWordChangeProblem({ ...off, wakeWordRequired: true }, { separatorWord: "Hewston" }, []) ?? "", /the wake word “Houston”/);
});

test("an everyday word is allowed with a warning", () => {
  assert.match(wakeWordWarning("Water") ?? "", /everyday word/);
  assert.equal(wakeWordWarning("Houston"), null);
});
