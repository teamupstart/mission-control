import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HeardRow } from "../src/web/components/RecentlyHeard.tsx";
import {
  focusUnknownNameNotice,
  parseVoiceVerbCommand,
  VOICE_FOCUS_COMMAND,
  voiceFocusedDetail,
  voiceFocusNameOffset,
  voiceVerbCommandCouldStart,
  type VoiceFocusParse,
} from "../src/shared/voice-commands.ts";
import { routeUtterance, VoiceUtteranceSchema, type HeardEntry } from "../src/shared/voice-routing.ts";
import { matchHeardName, nearHeardNames } from "../src/shared/voice-heard-words.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import {
  FOCUS_CORPUS_CASES, FOCUS_CORPUS_RESIDENTS, FOCUS_CORPUS_ROSTER, FOCUS_DEVELOPMENT_CASES, FOCUS_HOLDOUT_CASES, scoreFocusCorpus,
  type FocusOutcome,
} from "./fixtures/voice-focus-corpus.ts";

const agent = (name: string, extra: Partial<SpokenName> = {}): SpokenName => ({
  name, key: "task:" + name, kind: FOCUS_CORPUS_RESIDENTS.includes(name) ? "resident" : "session", taskId: name, sessionId: "s:" + name,
  role: "Builds", colorId: null, agent: "claude", state: "running", ...extra,
});
const roster = FOCUS_CORPUS_ROSTER.map(name => agent(name));

function outcomeOf(parse: VoiceFocusParse | null, held: boolean): FocusOutcome {
  if (!parse) return "none";
  const { match } = parse;
  if (match.kind === "exact" || match.kind === "phonetic") return `focus:${match.target.name}`;
  if (match.kind === "ask") return `ask:${match.candidates.map(c => c.name).join("/")}`;
  return focusUnknownNameNotice(parse, held) ? "notice" : "row";
}
const outcome = (text: string, held: boolean, names = roster) => outcomeOf(parseVoiceVerbCommand(text, names), held);

test("every corpus case scores as labeled, in Always-on and in a push-to-talk hold", () => {
  for (const held of [false, true]) {
    const score = scoreFocusCorpus(FOCUS_CORPUS_CASES, outcome, held);
    const wrong = FOCUS_CORPUS_CASES.filter(item => outcome(item.text, held) !== (held ? item.held ?? item.gold : item.gold))
      .map(item => `${item.id} ${item.text}: ${outcome(item.text, held)}`);
    assert.deepEqual(wrong, [], held ? "push-to-talk" : "always-on");
    assert.deepEqual(score.wrongAgents, [], "zero wrong agents");
    assert.deepEqual(score.misses, [], "every clean command focused");
    assert.equal(score.correct, score.cases);
  }
});

test("the holdout adds at least 40 new sentences across every label, and the development set is unchanged", () => {
  assert.equal(FOCUS_DEVELOPMENT_CASES.length, 51);
  assert.ok(FOCUS_HOLDOUT_CASES.length >= 40);
  assert.equal(new Set(FOCUS_CORPUS_CASES.map(item => item.id)).size, FOCUS_CORPUS_CASES.length, "unique ids");
  // Compared without case or punctuation: "Focus Will." and "focus Will" are the same sentence spoken.
  const sentence = (text: string) => text.toLowerCase().replace(/[^a-z' ]+/gu, " ").replace(/\s+/gu, " ").trim();
  const development = new Set(FOCUS_DEVELOPMENT_CASES.map(item => sentence(item.text)));
  assert.deepEqual(FOCUS_HOLDOUT_CASES.filter(item => development.has(sentence(item.text))).map(item => item.id), []);
  assert.equal(new Set(FOCUS_HOLDOUT_CASES.map(item => sentence(item.text))).size, FOCUS_HOLDOUT_CASES.length, "no repeat within the holdout");
  assert.deepEqual([...new Set(FOCUS_HOLDOUT_CASES.map(item => item.label))].toSorted(), [...new Set(FOCUS_DEVELOPMENT_CASES.map(item => item.label))].toSorted());
  // The name-first messages that contain the verb are mentions the grammar leaves to routing.
  for (const text of ["Luna, focus on the failing test.", "Carol, focus on the flaky spec."]) {
    assert.equal(FOCUS_HOLDOUT_CASES.find(item => item.text === text)?.gold, "none", text);
  }
});

test("the lead words are kept verbatim as the prefix, and only fillers and openers count as a bare lead", () => {
  const um = parseVoiceVerbCommand("Um, focus Steve.", roster)!;
  assert.equal(um.prefix, "Um, ");
  assert.equal(um.leadOnlyFillers, true);
  assert.equal(um.nameText, "Steve");
  const need = parseVoiceVerbCommand("We need to focus Luna.", roster)!;
  assert.equal(need.prefix, "We need to ");
  assert.equal(need.leadOnlyFillers, false);
  assert.equal(parseVoiceVerbCommand("focus Steve", roster)!.prefix, "");
});

test("the verb must be within the first five words", () => {
  assert.notEqual(parseVoiceVerbCommand("one two three four focus Steve", roster), null);
  assert.equal(parseVoiceVerbCommand("one two three four five focus Steve", roster), null);
});

test("a relay word in the verb's own phrase is not the command; one in an earlier phrase is", () => {
  assert.equal(parseVoiceVerbCommand("Tell Luna to focus Steve.", roster), null);
  assert.equal(parseVoiceVerbCommand("ask them to focus Steve", roster), null);
  assert.equal(outcome("Thanks. Focus Steve.", false), "focus:Steve");
});

test("the closing words are dropped from the name: please, thanks, thank you and now", () => {
  for (const closing of [", please", " please", ", thanks", " thank you", ", thank you", " now"]) {
    assert.equal(outcome("focus Steve" + closing + ".", false), "focus:Steve", closing);
  }
  // A roster name that ends in a closing word keeps it.
  assert.equal(outcome("focus Right Now", false, [...roster, agent("Right Now")]), "focus:Right Now");
});

test("the name is at most four words, matched whole", () => {
  const long = [...roster, agent("One Two Three Four")];
  assert.equal(outcome("focus One Two Three Four", false, long), "focus:One Two Three Four");
  assert.equal(outcome("focus One Two Three Four, thank you", false, long), "focus:One Two Three Four");
  assert.equal(parseVoiceVerbCommand("focus one two three four five", long), null);
  assert.equal(outcome("focus Release", false), "row", "part of a name is not the name");
});

test("a roster name in the lead words is an address, read with its own punctuation", () => {
  const dr = [...roster, agent("Dr. Ada")];
  assert.equal(parseVoiceVerbCommand("Dr. Ada, focus Steve", dr), null, "a message to Dr. Ada, as the address window reads it");
  assert.equal(parseVoiceVerbCommand("Release Captain, focus on the build.", roster), null, "a two-word name in the lead");
  assert.equal(outcome("Dr. Ada", false, dr), "none");
  assert.equal(outcome("Um, focus Dr. Ada", false, dr), "focus:Dr. Ada");
});

test("a roster name spelled like the verb routes to that agent, not the command", () => {
  const named = [...roster, agent("Focus")];
  assert.equal(parseVoiceVerbCommand("focus Steve", named), null);
  assert.equal(parseVoiceVerbCommand("Focus, check the build", named), null);
});

test("a name in doubt asks; a sound-alike with no rival focuses by sound", () => {
  const steveOnly = roster.filter(entry => entry.name !== "Stevie");
  const steven = parseVoiceVerbCommand("focus Steven", steveOnly)!;
  assert.equal(steven.match.kind, "phonetic");
  assert.equal(outcome("focus Steven", false), "ask:Steve/Stevie");
  // A name two agents share asks, unless exactly one of them runs.
  const twins = [...roster, agent("Steve", { key: "task:Steve-2", sessionId: "s:Steve-2" })];
  assert.equal(outcome("focus Steve", false, twins), "ask:Steve/Steve");
  const oneRunning = [...roster, agent("Steve", { key: "task:Steve-2", sessionId: "s:Steve-2", state: "not-running" })];
  assert.equal(outcome("focus Steve", false, oneRunning), "focus:Steve");
});

test("an unknown name gets a notice in a hold, and in Always-on only for one uncommon word after fillers", () => {
  const notice = (text: string, held: boolean) => focusUnknownNameNotice(parseVoiceVerbCommand(text, roster)!, held);
  assert.equal(notice("focus Orion", false), true);
  assert.equal(notice("Um, focus Orion.", false), true);
  assert.equal(notice("Focus on it.", false), false, "an everyday word");
  assert.equal(notice("We should focus on testing.", false), false, "words other than fillers before the verb");
  assert.equal(notice("focus Orion Belt", false), false, "more than one word");
  for (const text of ["Focus on it.", "We should focus on testing.", "focus Orion Belt"]) assert.equal(notice(text, true), true, text);
});

test("couldStart holds through a four-word name and thank you, and lets go at the seventh word", () => {
  const could = voiceVerbCommandCouldStart;
  assert.equal(could("Um,"), false);
  assert.equal(could("Um, focus"), true);
  assert.equal(could("focus on"), true);
  assert.equal(could("focus Release Captain"), true);
  assert.equal(could("focus one two three four thank you"), true);
  assert.equal(could("focus on one two three four thank you"), true, "on is part of the verb");
  assert.equal(could("focus one two three four thank you seven"), false);
  assert.equal(could("one two three four five focus"), false);
  assert.equal(VOICE_FOCUS_COMMAND.couldStart("we need to focus Steve"), true);
});

test("the grammar reads names with routing's shared matcher, one length at a time", () => {
  const steve = roster.filter(entry => entry.name === "Steve" || entry.name === "Release Captain");
  assert.deepEqual(matchHeardName(["steve"], steve), { match: "exact", candidates: [steve[0]], length: 1 });
  // The focus grammar reads only the whole span: a four-word name leaves the shorter lengths out.
  assert.deepEqual(matchHeardName([undefined, "release captain"], steve), { match: "exact", candidates: [steve[1]], length: 2 });
  assert.equal(matchHeardName(["stevo"], steve)?.match, "phonetic");
  assert.equal(matchHeardName(["steve's"], steve, { possessiveTalksAbout: true }), null);
  assert.equal(matchHeardName(["steve's"], steve)?.match, "phonetic");
  assert.equal(matchHeardName(["orion"], [agent("Luna")]), null);
  // The one-edit near miss is shared too, with routeOpening's near-miss rule.
  assert.deepEqual(nearHeardNames("luka", [agent("Luna")]).map(t => t.name), ["Luna"]);
  assert.deepEqual(nearHeardNames("orion", [agent("Luna")]), []);
  // The address window's outcome for the same words is unchanged.
  const decision = routeUtterance(VoiceUtteranceSchema.parse({ id: "x", capturedAt: 1, text: "Steve, check it", words: [], backend: "fluidaudio" }), { roster });
  assert.equal(decision.kind === "addressed" && decision.target.name, "Steve");
});

test("Recently heard marks the name after the verb, for a focus and for a focus that asked", () => {
  const row = (entry: Partial<HeardEntry>) => renderToStaticMarkup(createElement("table", null, createElement("tbody", null,
    createElement(HeardRow, { roster: [], now: 0, entry: { id: "x", time: 0, text: "", outcome: "control", rule: "focus", matchedName: null,
      pauseMs: null, detail: "", ...entry } }))));
  const mark = (html: string) => /<mark[^>]*>([^<]*)<\/mark>/u.exec(html)?.[1];
  assert.equal(mark(row({ text: "focus Steve", matchedName: "Steve", detail: "Focused Steve" })), "Steve");
  assert.equal(mark(row({ text: "Um, focus on Release Captain.", prefix: "Um, ", matchedName: "Release Captain", detail: "Focused Release Captain" })), "Release Captain");
  assert.equal(mark(row({ text: "focus Steven", rule: "focus-unsure", outcome: "unsure", suggested: ["Steve", "Stevie"] })), "Steven");
  assert.equal(mark(row({ text: "Um, focus Luka", rule: "focus-unsure", outcome: "unsure", prefix: "Um, ", suggested: ["Luna"] })), "Luka");
  // "by sound" is read from the detail the router writes, through the same helper.
  assert.match(row({ text: "focus Steven", matchedName: "Steve", detail: voiceFocusedDetail("Steve", { background: false, bySound: true }) }), /Steve<\/strong>, by sound/u);
  assert.doesNotMatch(row({ text: "focus Steve", matchedName: "Steve", detail: voiceFocusedDetail("Steve", { background: false, bySound: false }) }), /by sound/u);
  assert.equal(voiceFocusNameOffset("We need to focus on Luna.", "We need to ".length), 20);
  assert.equal(voiceFocusNameOffset("I can't focus."), null);
});

// "switch to" and "swap to": the same command, said with verbs a recognizer mishears less often.
const SWITCH_VERBS = ["switch to", "swap to", "Switch two", "swap too", "switch 2"];
const withMango = [...roster, agent("Mango")];

test("switch to and swap to do whatever focus does with a name, in every to form", () => {
  // Every corpus case that focuses or asks does the same after each new verb. A notice or a row
  // after "focus" is not the command after the new verbs: only a name makes them the command.
  for (const verb of SWITCH_VERBS) {
    for (const held of [false, true]) {
      const wrong = FOCUS_CORPUS_CASES.filter(item => /\bfocus\b/iu.test(item.text)).flatMap(item => {
        const text = item.text.replace(/\bfocus(?:\s+on)?\b/iu, verb);
        const focus = held ? item.held ?? item.gold : item.gold;
        const expected = focus === "notice" || focus === "row" ? "none" : focus;
        const got = outcome(text, held);
        return got === expected ? [] : [`${item.id} ${text}: ${got}, expected ${expected}`];
      });
      assert.deepEqual(wrong, [], `${verb}${held ? ", push-to-talk" : ""}`);
    }
  }
});

test("switch to keeps the call sign, sound-alikes, near misses, the ask, the lead words and the closing words", () => {
  for (const verb of ["switch to", "swap to"]) {
    assert.equal(outcome(`${verb} Mango`, false, withMango), "focus:Mango", verb);
    assert.equal(outcome(`Hey, ${verb} Mango.`, false, withMango), "focus:Mango");
    assert.equal(outcome(`um, ${verb} Mango`, false, withMango), "focus:Mango");
    assert.equal(outcome(`${verb} Mango, please.`, false, withMango), "focus:Mango");
    assert.equal(outcome(`${verb} Mango, thank you`, false, withMango), "focus:Mango");
    assert.equal(outcome(`${verb} Release Captain thanks`, false), "focus:Release Captain");
    assert.equal(outcome(`${verb}, Sage.`, false), "focus:Sage", "a comma after the verb");
    assert.equal(outcome(`${verb} Steven`, false), "ask:Steve/Stevie");
    assert.equal(parseVoiceVerbCommand(`${verb} Steven`, roster.filter(entry => entry.name !== "Stevie"))!.match.kind, "phonetic");
    assert.equal(outcome(`${verb} Luka`, false), "ask:Luna", "a one-edit near miss asks");
    const twins = [...roster, agent("Steve", { key: "task:Steve-2", sessionId: "s:Steve-2" })];
    assert.equal(outcome(`${verb} Steve`, false, twins), "ask:Steve/Steve");
  }
  const hey = parseVoiceVerbCommand("Hey, switch to Mango.", withMango)!;
  assert.deepEqual([hey.command, hey.prefix, hey.leadOnlyFillers, hey.nameText], ["focus", "Hey, ", true, "Mango"]);
  assert.equal(parseVoiceVerbCommand("We need to swap to Luna.", roster)!.prefix, "We need to ");
});

test("switch to and swap to are ordinary speech: every guard holds, and a non-name falls through to routing", () => {
  const none = (text: string, names = withMango) => assert.equal(parseVoiceVerbCommand(text, names), null, text);
  // Relayed speech and a message to an agent.
  none("Tell Luna to switch to Steve.");
  none("ask them to swap to Mango");
  none("Steve, switch to the other branch.");
  none("Release Captain, swap to Mango.");
  // A name nobody answers to, or a name with more words after it.
  for (const text of ["switch to the main branch", "Let's swap to yarn.", "switch to Orion", "Swap to it.", "switch two that",
    "switch to Steve on the build", "switch to Steve's branch", "swap to Steve, check the build", "switch to", "switch to."]) none(text);
  for (const held of [false, true]) assert.equal(outcome("switch to Orion", held), "none", "never a notice");
  // A near miss asks after every verb, as it does after "focus", even when the word heard is an everyday word.
  for (const text of ["Focus on it.", "Swap to it.", "switch two it"]) assert.equal(outcome(text, false, [...roster, agent("Kit")]), "ask:Kit", text);
  // The verb needs its "to", plainly spaced, within the first five words.
  for (const text of ["switch Steve", "swap Mango", "Switch. To Steve.", "switch, to Steve", "one two three four five switch to Steve"]) none(text);
  assert.equal(outcome("one two three four switch to Steve", false), "focus:Steve");
  assert.equal(outcome("switch the build, focus Steve", false), "focus:Steve", "a switch without its to is a lead word, as before");
});

test("a roster name spelled like a new verb word keeps addressing its agent; the other verbs still work", () => {
  for (const word of ["Switch", "Swap"]) {
    const named = [...roster, agent(word)];
    assert.equal(parseVoiceVerbCommand(`${word} to Steve`, named), null, word);
    assert.equal(parseVoiceVerbCommand(`${word}, to Steve`, named), null, word);
    assert.equal(parseVoiceVerbCommand(`${word}, check the build`, named), null, word);
    assert.equal(outcome("focus Steve", false, named), "focus:Steve", word);
  }
  const focusNamed = [...roster, agent("Focus")];
  assert.equal(parseVoiceVerbCommand("Focus, switch to Steve", focusNamed), null, "a message to Focus");
  assert.equal(outcome("switch to Steve", false, focusNamed), "focus:Steve");
  assert.equal(outcome("swap to Luna", false, [...roster, agent("Switch")]), "focus:Luna");
});

test("couldStart holds switch and swap, and their to forms, through a four-word name and thank you", () => {
  const could = voiceVerbCommandCouldStart;
  for (const text of ["switch", "Um, switch", "swap", "switch to", "Hey, swap two", "switch 2", "switch too Release",
    "switch to one two three four thank you", "we need to swap to Steve"]) assert.equal(could(text), true, text);
  for (const text of ["switch the", "switch the build to main", "swap it", "switch to one two three four thank you seven",
    "one two three four five switch"]) assert.equal(could(text), false, text);
});

test("Recently heard marks the name after switch to and swap to", () => {
  assert.equal(voiceFocusNameOffset("Hey, switch to Mango.", "Hey, ".length), 15);
  assert.equal(voiceFocusNameOffset("swap 2 Steve"), 7);
  assert.equal(voiceFocusNameOffset("switch the build"), null);
  const html = renderToStaticMarkup(createElement("table", null, createElement("tbody", null,
    createElement(HeardRow, { roster: [], now: 0, entry: { id: "x", time: 0, text: "Um, swap two Steve.", outcome: "control", rule: "focus",
      matchedName: "Steve", pauseMs: null, detail: "Focused Steve", prefix: "Um, " } }))));
  assert.equal(/<mark[^>]*>([^<]*)<\/mark>/u.exec(html)?.[1], "Steve");
});

test("Recently heard marks the name after the verb the parse read, even when the name holds a verb word", () => {
  const deep = [...roster, agent("Deep Focus")];
  const parse = parseVoiceVerbCommand("switch to Deep Focus", deep)!;
  assert.deepEqual([parse.prefix, parse.nameText], ["", "Deep Focus"]);
  assert.equal(voiceFocusNameOffset("switch to Deep Focus", parse.prefix.length), 10);
  assert.equal(voiceFocusNameOffset("switch to Deep Focus", 99), null, "no verb starts there");
  const marks = (text: string, matchedName: string, prefix?: string) => /<mark[^>]*>([^<]*)<\/mark>/u.exec(renderToStaticMarkup(createElement("table", null,
    createElement("tbody", null, createElement(HeardRow, { roster: [], now: 0, entry: { id: "x", time: 0, text, outcome: "control", rule: "focus",
      matchedName, pauseMs: null, detail: "Focused " + matchedName, ...(prefix && { prefix }) } })))))?.[1];
  assert.equal(marks("switch to Deep Focus", "Deep Focus"), "Deep Focus");
  assert.equal(marks("switch to main, focus Steve", "Steve", parseVoiceVerbCommand("switch to main, focus Steve", roster)!.prefix), "Steve");
});

test("a switch to that is not the command hands on to a later verb, as lead words did before", () => {
  // Before switch to was a verb, "switch to main," were lead words before "focus".
  assert.equal(outcome("switch to main, focus Steve", false), "focus:Steve");
  assert.equal(parseVoiceVerbCommand("switch to main, focus Steve", roster)!.prefix, "switch to main, ");
  assert.equal(outcome("swap to Orion, switch to Luna", false), "focus:Luna");
  // A switch to that is the command wins; the guards still apply to the later verb.
  assert.equal(outcome("switch to Steve", false), "focus:Steve");
  assert.equal(parseVoiceVerbCommand("switch to Luna, focus Steve", roster), null, "Luna in the lead addresses Luna");
  assert.equal(parseVoiceVerbCommand("switch to main, ask focus Steve", roster), null, "a relay word in the later verb's phrase");
  assert.equal(parseVoiceVerbCommand("one two switch to main, focus Steve", roster), null, "the later verb is still read only within the window");
  // A "focus" that is not the command still ends the search, as before.
  assert.equal(parseVoiceVerbCommand("focus Steve on it, switch to Luna", roster), null);
  // Recently heard marks the name after the verb that was read, and the preview hold covers the later verb.
  assert.equal(voiceFocusNameOffset("switch to main, focus Steve", "switch to main, ".length), 22);
  assert.equal(voiceVerbCommandCouldStart("switch to main, focus"), true);
  assert.equal(voiceVerbCommandCouldStart("focus one two three four thank you, switch"), false, "nothing after a focus is read");
});
