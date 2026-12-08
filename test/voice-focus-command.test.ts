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
  assert.equal(voiceFocusNameOffset("We need to focus on Luna."), 20);
  assert.equal(voiceFocusNameOffset("I can't focus."), null);
});
