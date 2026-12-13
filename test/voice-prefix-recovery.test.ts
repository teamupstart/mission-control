import assert from "node:assert/strict";
import { before, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { HeardRow } from "../src/web/components/RecentlyHeard.tsx";
import { VoiceRouter } from "../src/server/voice/router.ts";
import { fillerOnlyCapture, routeUtterance, VOICE_ADDRESS_WINDOW_WORDS, VOICE_FILLER_ONLY_WORDS, VoiceUtteranceSchema, type HeardEntry, type VoiceCard, type VoiceRouteDecision, type VoiceUtterance } from "../src/shared/voice-routing.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import { FEATURE_FLAGS } from "../src/shared/feature-flag-registry.ts";
import { VOICE_PREFIX_RECOVERY_FLAG } from "../src/shared/voice.ts";
import {
  FILLER_ONLY_HOLDS, PREFIX_HOLDOUT_CASES, PREFIX_SCOUT_CASES, PREFIX_SCOUT_ROSTER, PREFIX_AUDIO_ROSTER, REPORTED_NOISE_WORDS, REPORTED_SIDEKICK_MESSAGES,
  REPORTED_SIDEKICK_NAME_ONLY, approvedRouteChange, excusedUnsafe, isWindowRoute, prefixOpening, reportedText, scorePrefixOutcome, type PrefixOutcome,
  type PrefixScoredRow,
} from "./fixtures/voice-prefix-corpus.ts";

before(() => { ensureNativeStateLockAddon(); });

const agent = (name: string): SpokenName => ({ name, key: "task:" + name, kind: "session", taskId: name, sessionId: "s:" + name,
  role: "Builds", colorId: null, agent: "claude", state: "running" });
const scoutRoster = PREFIX_SCOUT_ROSTER.map(agent);
const utterance = (text: string, words: VoiceUtterance["words"] = []) =>
  VoiceUtteranceSchema.parse({ id: "one", capturedAt: 1, text, words, backend: "fluidaudio" });
const route = (text: string, prefixRecovery = true, roster = scoutRoster, words: VoiceUtterance["words"] = []) =>
  routeUtterance(utterance(text, words), { roster, prefixRecovery });
/** The same capture from a push-to-talk hold. */
const held = (text: string, roster = scoutRoster) => routeUtterance(utterance(text), { roster, prefixRecovery: true, localHold: true });

function outcome(decision: VoiceRouteDecision): PrefixOutcome {
  switch (decision.kind) {
    case "addressed": return `route:${decision.target.name}`;
    case "needs-model": return decision.reason === "second-name" ? `route:${decision.target.name}` : `ask:${decision.candidates.map(c => c.name).join("/")}`;
    case "suggest": return `ask:${decision.candidates.map(c => c.name).join("/")}`;
    case "control": return "control";
    case "ignored": return "drop";
    // No prefix-recovery case is a resend command; the resend corpus scores those (test/voice-resend.test.ts).
    case "resend": throw new Error("A prefix case matched the resend grammar.");
  }
}

test("the preview flag is declared off by default and readable by sessions", () => {
  const flag = FEATURE_FLAGS.find(candidate => candidate.id === VOICE_PREFIX_RECOVERY_FLAG);
  assert.equal(flag?.stage, "preview");
  assert.match(flag!.description, /call sign in the first five words/);
  assert.equal(VOICE_ADDRESS_WINDOW_WORDS, 5);
});

// Operator decision, 2026-12-04 (review fefb544e): a roster name within the first five words is an
// address, and a message that only mentions an agent there can be sent to it. The corpus labels
// such mentions `none`, so they score as `unintended-send`; these tests pin exactly which ones, and
// that nothing ever goes to the wrong agent.
function windowRouted(text: string, roster: readonly string[], name: string): boolean {
  const words = text.split(/[\s,]+/u).filter(Boolean).slice(0, VOICE_ADDRESS_WINDOW_WORDS).join(" ").toLowerCase();
  return roster.includes(name) && words.includes(name.toLowerCase());
}

test("on the scout's written corpus every prefixed address routes or asks, nothing goes to the wrong agent, and only mentions in the window are sent", () => {
  const scores: Record<string, string[]> = {};
  for (const item of PREFIX_SCOUT_CASES) {
    const off = outcome(route(item.text, false));
    const on = outcome(route(item.text));
    if (off !== "drop") assert.equal(on, off, `${item.id} changed a route that works today`);
    const score = scorePrefixOutcome(item.gold, on);
    (scores[score] ??= []).push(item.id);
    if (score === "unintended-send" || score === "silent-guess") assert.ok(windowRouted(item.text, PREFIX_SCOUT_ROSTER, on.slice(6)), `${item.id} ${item.text}: ${on}`);
  }
  assert.equal(scores["wrong-recipient"], undefined);
  assert.equal(scores["asked-wrong"], undefined);
  assert.equal(scores["unintended-control"], undefined);
  // All 37 prefixed addresses are recovered: 34 route and the three sound-alikes ask.
  const prefixed = PREFIX_SCOUT_CASES.filter(item => item.gold.startsWith("route:") && item.category !== "control").map(item => item.id);
  assert.equal(prefixed.length, 37);
  assert.equal(scores.routed!.filter(id => prefixed.includes(id)).length, 34);
  assert.deepEqual(scores.asked!.filter(id => prefixed.includes(id)), ["n10", "n11", "s01"]);
  assert.equal(scores.dropped, undefined);
  // The accepted cost: these mentions name an agent in their first five words with no relay word or possessive.
  assert.deepEqual(scores["unintended-send"], ["m01", "m02", "m04", "m07", "m08", "m10", "m11", "m12", "m13", "m14", "m15"]);
  // No ordinary mention opens a card: a word that only sounds like a name asks only with punctuation after it.
  assert.equal(scores["needless-ask"], undefined);
  // Relays, possessives and a bare name stay unrouted.
  assert.deepEqual(scores["kept-unrouted"], ["c03", "m03", "m05", "m06", "m09", "m16", "m17", "s05"]);
  // Two names in the window: the first wins and the second is a split or mention, as the opening rule does for c08.
  assert.deepEqual(scores["silent-guess"], ["c08", "a01", "a02", "a03", "a06"]);
});

test("the holdout's transcripts, as written, keep every route that works today except ho07, which now reaches Luna, and never send to the wrong agent", () => {
  const roster = PREFIX_AUDIO_ROSTER.map(agent);
  const unintended: string[] = [];
  for (const item of PREFIX_HOLDOUT_CASES) {
    // A spoken Cancel is scored against the card before it in the audio run.
    if (item.gold === "cancel") continue;
    const off = outcome(route(item.text, false, roster));
    const on = outcome(route(item.text, true, roster));
    // ho07 “Well, Luna, …”: “Well” only sounds like Will or Willow, so the exact Luna after it wins.
    if (off !== "drop" && item.id !== "ho07") assert.equal(on, off, `${item.id} changed a route that works today`);
    const score = scorePrefixOutcome(item.gold, on);
    // The window never adds a wrong recipient.
    if (on !== off) assert.ok(score !== "wrong-recipient" && score !== "asked-wrong" && score !== "unintended-control", `${item.id} ${item.text}: ${on}`);
    if (score === "unintended-send" || score === "silent-guess") {
      assert.ok(windowRouted(item.text, PREFIX_AUDIO_ROSTER, on.slice(6)), `${item.id} ${item.text}: ${on}`);
      unintended.push(item.id);
    }
    if (item.category === "opener") assert.equal(score, "routed", `${item.id} ${item.text}: ${on}`);
  }
  assert.equal(outcome(route("Well, Luna, try the other branch.", false, roster)), "ask:Will/Willow");
  assert.equal(outcome(route("Well, Luna, try the other branch.", true, roster)), "route:Luna");
  assert.deepEqual(unintended, ["hm01", "hm02", "hm04", "hm05", "hm06", "hm09", "hm10", "hm11", "hm12", "hm14", "hm15", "hm16", "ha01", "ha02", "ha03", "ha04"]);
});

test("each reported Sidekick message routes with its exact text, the bare name asks for a message and lone noise words stay ignored", () => {
  const sidekick = agent("Sidekick");
  const roster = [sidekick, agent("Steve")];
  for (const reported of REPORTED_SIDEKICK_MESSAGES) {
    assert.deepEqual(route(reportedText(reported), true, roster),
      { kind: "addressed", target: sidekick, match: "exact", text: reported.message, pauseMs: null, prefix: reported.prefix }, reported.heardAt);
    // Before the window, the same capture was dropped.
    assert.deepEqual(route(reportedText(reported), false, roster), { kind: "ignored", reason: "no-name" }, reported.heardAt);
  }
  assert.deepEqual(route(REPORTED_SIDEKICK_NAME_ONLY.text, true, roster),
    { kind: "ignored", reason: "no-message", closest: "Sidekick", prefix: REPORTED_SIDEKICK_NAME_ONLY.prefix });
  for (const { text } of REPORTED_NOISE_WORDS) assert.deepEqual(route(text, true, roster), { kind: "ignored", reason: "no-name" }, text);
});

test("a call sign starting at word 1 through 5 routes; at word 6 it does not", () => {
  const sidekick = agent("Sidekick");
  const roster = [sidekick, agent("Steve")];
  const fillers = ["Mm.", "yeah", "okay", "so", "um", "right"];
  for (let position = 1; position <= 6; position++) {
    const prefix = fillers.slice(0, position - 1).map(word => word + " ").join("");
    const decision = route(prefix + "Sidekick, check the build.", true, roster);
    if (position <= VOICE_ADDRESS_WINDOW_WORDS) {
      assert.deepEqual(decision, { kind: "addressed", target: sidekick, match: "exact", text: "check the build.", pauseMs: null,
        ...(position > 1 && { prefix }) }, `word ${position}`);
    } else {
      assert.deepEqual(decision, { kind: "ignored", reason: "no-name" }, `word ${position}`);
    }
  }
  // Any words can come first, not only fillers.
  assert.equal(outcome(route("Fish fish fish. Steve, check the build.")), "route:Steve");
  assert.equal(outcome(route("one two three four five Steve, check the build.")), "drop");
  // A word glued to the name by punctuation is a word of its own, so the name keeps its spoken position.
  for (const glued of ["Mm.", "Yeah-", "Okay…"]) {
    assert.deepEqual(route(`one two three ${glued}Sidekick, check the build.`, true, roster),
      { kind: "addressed", target: sidekick, match: "exact", text: "check the build.", pauseMs: null, prefix: `one two three ${glued}` }, `${glued} word 5`);
    assert.deepEqual(route(`one two three four ${glued}Sidekick, check the build.`, true, roster), { kind: "ignored", reason: "no-name" }, `${glued} word 6`);
  }
  assert.deepEqual(route("one two three four Mm.Steven, check the build.", true, roster), { kind: "ignored", reason: "no-name" });
  // A hyphenated filler is one word: Sidekick is fifth here.
  assert.equal(outcome(route("one two three mm-hmm Sidekick, check the build.", true, roster)), "route:Sidekick");
});

test("a multi-word call sign, a noise word glued to the name and a prefix of two to four words all route", () => {
  const captain = agent("Release Captain");
  assert.deepEqual(route("Um so Release Captain, tag the build."), { kind: "addressed", target: captain, match: "exact", text: "tag the build.", pauseMs: null, prefix: "Um so " });
  // The name may start at word 5 and end at word 6.
  assert.deepEqual(route("Uh um er okay Release Captain, tag it."), { kind: "addressed", target: captain, match: "exact", text: "tag it.", pauseMs: null, prefix: "Uh um er okay " });
  // Only whitespace joins the words of a call sign.
  assert.equal(route("Uh. Release. Captain, tag it.").kind, "ignored");
  const sidekick = agent("Sidekick");
  const roster = [sidekick, agent("Steve")];
  for (const [text, prefix] of [["Mm.Sidekick, check the build.", "Mm."], ["Yeah-Sidekick, check the build.", "Yeah-"], ["Okay…sidekick check the build.", "Okay…"]] as const) {
    const decision = route(text, true, roster);
    assert.ok(decision.kind === "addressed" && decision.target === sidekick && decision.prefix === prefix, text);
  }
  for (const prefix of ["Mm. Yeah. ", "Mm. Yeah. Okay. ", "Mm. Yeah. Okay. So, "]) {
    assert.deepEqual(route(prefix + "Sidekick, check the build and run the tests.", true, roster),
      { kind: "addressed", target: sidekick, match: "exact", text: "check the build and run the tests.", pauseMs: null, prefix });
  }
});

test("a recovered address keeps compound messages, commas and the addressed Stop", () => {
  const steve = agent("Steve");
  assert.deepEqual(route("Um, Steve, check the build."), { kind: "addressed", target: steve, match: "exact", text: "check the build.", pauseMs: null, prefix: "Um, " });
  assert.deepEqual(route("Okay so Will, grab the logs."), { kind: "addressed", target: agent("Will"), match: "exact", text: "grab the logs.", pauseMs: null, prefix: "Okay so " });
  // The comma and and/or guards are gone: a compound command after a prefix routes as it does without one.
  assert.deepEqual(route("Okay, Steve, check the build, then run the tests."), { kind: "addressed", target: steve, match: "exact", text: "check the build, then run the tests.", pauseMs: null, prefix: "Okay, " });
  assert.equal(outcome(route("Um, Luna, pull main and rebase.")), "route:Luna");
  // No comma after the name is needed either.
  assert.equal(outcome(route("Hey Steve check the build")), "route:Steve");
  assert.deepEqual(route("Uh, Luna, stop."), { kind: "addressed", target: agent("Luna"), match: "exact", command: "stop", text: "stop.", pauseMs: null, prefix: "Uh, " });
});

test("timed words are read after the dropped ones, so the pause after the name is still measured", () => {
  const words = [["Um,", 0, 200], ["Steve,", 500, 800], ["check", 1100, 1300], ["the", 1300, 1400], ["build.", 1400, 1700]]
    .map(([text, startMs, endMs]) => ({ text: text as string, startMs: startMs as number, endMs: endMs as number }));
  const decision = route("Um, Steve, check the build.", true, scoutRoster, words);
  assert.equal(decision.kind === "addressed" && decision.pauseMs, 300);
});

test("a relay word or a possessive keeps a name from addressing, and a later name in the window can still address", () => {
  for (const text of ["Tell Steve, check the build.", "I told Steve to check it", "Uh Steve's build broke", "Okay Steve's pull request is merged.",
    "Please ask Will to check the build.", "Tell Steve and Luna, check the build.", "Um, I told Steve, check the build.", "Let Luna know the build is red."]) {
    assert.deepEqual(route(text), { kind: "ignored", reason: "no-name" }, text);
  }
  // The relay word ends with its phrase: a comma or a sentence mark starts a new one.
  assert.equal(outcome(route("Let me think. Luna, check the build.")), "route:Luna");
  assert.equal(outcome(route("Thanks, Steve, check the build.")), "route:Steve");
  assert.equal(outcome(route("Yeah, Steve's on it. Luna, check the build.")), "route:Luna");
  // The operator's guard case as the first word: with the window it is a mention, with the flag off the opening rule still hears Steve.
  for (const text of ["Steve's build broke", "Steven's build broke", "Luna's tests are green."]) {
    assert.deepEqual(route(text), { kind: "ignored", reason: "no-name" }, text);
  }
  assert.equal(outcome(route("Steve's build broke", false)), "route:Steve");
  assert.equal(outcome(route("Steve's build broke. Luna, check it.")), "route:Luna");
});

test("a first word that only sounds like a call sign is read like any word in the window: an exact call sign wins, otherwise it asks", () => {
  const [steve, luna] = ["Steve", "Luna"].map(name => scoutRoster.find(item => item.name === name)!);
  assert.deepEqual(route("Well, Luna, try the other branch."), { kind: "addressed", target: luna, match: "exact", text: "try the other branch.", pauseMs: null, prefix: "Well, " });
  assert.equal(outcome(route("Well, Luna, try the other branch.", false)), "ask:Will/Willow");
  // The earliest exact name wins even where the opening rule reads it as a second message.
  assert.deepEqual(route("Steven, check the build, Luna run the tests."),
    { kind: "addressed", target: luna, match: "exact", text: "run the tests.", pauseMs: null, prefix: "Steven, check the build, " });
  assert.equal(outcome(route("Steven, check the build, Luna run the tests.", false)), "route:Steve");
  // With no exact name in the window the sound-alike asks on an unsure card: it is never sent and the model is never asked.
  assert.deepEqual(route("Steven, check the build."), { kind: "suggest", candidates: [steve], text: "check the build.", prefix: "", pauseMs: null });
  assert.equal(outcome(route("Steven, check the build.", false)), "route:Steve");
  // A first word the opening rule sends by sound asks with or without punctuation after it, in Always-on too.
  assert.equal(outcome(route("Steven check the build")), "ask:Steve");
  assert.equal(outcome(route("Can you look at this?", true, PREFIX_AUDIO_ROSTER.map(agent))), "ask:Quinn");
  assert.equal(outcome(route("Can you look at this?", false, PREFIX_AUDIO_ROSTER.map(agent))), "route:Quinn");
  assert.equal(outcome(route("Steven, tell Luna to check the build.")), "ask:Steve");
  assert.equal(outcome(route("Well, Steven, check the build.")), "ask:Steve");
  // A filler that sounds like two names is offered as both when nothing else in the window is a name.
  assert.deepEqual(route("Well, check the build."), { kind: "suggest", candidates: ["Will", "Willow"].map(name => scoutRoster.find(item => item.name === name)!),
    text: "check the build.", prefix: "", pauseMs: null });
  // An exact first word is final, whatever follows it.
  assert.equal(outcome(route("Will, Luna is done.")), "route:Will");
  // A wrapped name glued to the next word is read as the opening rule reads it, so it stays the earliest exact name.
  const wrapped = route("Um, (Steve)check Luna is ready.");
  assert.deepEqual([wrapped.kind, wrapped.kind === "needs-model" && wrapped.reason === "second-name" && wrapped.target.name, "prefix" in wrapped && wrapped.prefix],
    ["needs-model", "Steve", "Um, "]);
  assert.equal(outcome(route("(Steve)check Luna is ready.", false)), "route:Steve");
});

test("the router offers a sound-alike first word on an unsure card and sends nothing until a pick", async t => {
  for (const localHold of [false, true]) {
    const { router, cards, delivered, say, entry } = routerWith(true);
    t.after(() => router.reset());
    const id = await say("Steven, check the build.", localHold);
    assert.deepEqual([cards.at(-1)?.id, cards.at(-1)?.state, cards.at(-1)?.reason, cards.at(-1)?.prefix, cards.at(-1)?.candidates.map(c => c.title)],
      [id, "unsure", "suggested-prefix", undefined, ["Steve"]]);
    assert.deepEqual([entry(id).rule, entry(id).suggested, entry(id).prefix], ["suggested-prefix", ["Steve"], undefined]);
    assert.deepEqual(delivered, []);
  }
});

test("two names in the window: the first wins and the second is a split or mention exactly as without a prefix", () => {
  const text = "Um, Steve, ask Luna about the build.";
  const split = route(text);
  assert.ok(split.kind === "needs-model" && split.reason === "second-name" && split.target.name === "Steve" && split.prefix === "Um, ");
  // The split offset points into the whole capture, which is what the model step quotes.
  assert.deepEqual(split.kind === "needs-model" && split.splits.map(s => s.at), [text.indexOf("Luna")]);
  for (const [prefixed, bare] of [["Um, Steve and Luna, check the build.", "Steve and Luna, check the build."],
    ["Hey, Luna, Steve, run the tests.", "Luna, Steve, run the tests."], ["Um, Steve, check the build, and Luna, run the tests.", "Steve, check the build, and Luna, run the tests."]]) {
    const recovered = route(prefixed!);
    const opening = route(bare!, false);
    assert.equal(recovered.kind, opening.kind, prefixed);
    assert.equal("target" in recovered && recovered.target, "target" in opening && opening.target, prefixed);
    assert.equal("text" in recovered && recovered.text, "text" in opening && opening.text, prefixed);
  }
});

test("a name several agents share routes to its sole running owner, and otherwise asks the operator, never the model", () => {
  const running = { ...agent("Steve"), key: "task:running" };
  const stopped = { ...agent("Steve"), key: "task:stopped", state: "not-running" as const };
  assert.deepEqual(route("Yeah. Steve, check the build.", true, [stopped, running]),
    { kind: "addressed", target: running, match: "exact", text: "check the build.", pauseMs: null, prefix: "Yeah. " });
  const other = { ...agent("Steve"), key: "task:other" };
  assert.deepEqual(route("Yeah. Steve, check the build.", true, [running, other]),
    { kind: "suggest", candidates: [running, other], text: "check the build.", prefix: "Yeah. ", pauseMs: null });
});

test("a sound-alike or one-letter near miss in the window asks; an off-roster name or a filler that sounds like one does not", () => {
  const asked = (decision: VoiceRouteDecision, text: string) => {
    assert.equal(decision.kind, "suggest", text);
    return decision.kind === "suggest" ? [decision.candidates.map(c => c.name), decision.text, decision.prefix] : [];
  };
  const ask = (text: string, roster = scoutRoster) => asked(route(text, true, roster), text);
  const askHeld = (text: string, roster = scoutRoster) => asked(held(text, roster), text);
  assert.deepEqual(ask("Uh, Steven, check the build."), [["Steve"], "check the build.", "Uh, "]);
  assert.deepEqual(ask("Um, Wil, check the build."), [["Will"], "check the build.", "Um, "]);
  // As the first word too, with punctuation after it.
  assert.deepEqual(ask("Stev, check the build."), [["Steve"], "check the build.", ""]);
  // With no punctuation after the name, an Always-on capture reads like ordinary speech and opens no card;
  // a push-to-talk hold was meant for someone, so it asks.
  for (const text of ["Uh Stevie check the build", "Stev check the build"]) assert.deepEqual(route(text), { kind: "ignored", reason: text.startsWith("Uh") ? "no-name" : "near-miss",
    ...(!text.startsWith("Uh") && { closest: "Steve" }) }, text);
  assert.deepEqual(askHeld("Uh Stevie check the build"), [["Steve"], "check the build", "Uh "]);
  assert.deepEqual(askHeld("Stev check the build"), [["Steve"], "check the build", ""]);
  const withCarol = PREFIX_AUDIO_ROSTER.map(agent);
  assert.deepEqual(ask("Um, Caroline, run the tests.", withCarol), [["Carol"], "run the tests.", "Um, "]);
  assert.equal(route("Um, Noah, check the build.", true, withCarol).kind, "ignored");
  // An exact name later in the window beats an earlier sound-alike.
  assert.equal(outcome(route("Uh, Steven. Luna, check the build.")), "route:Luna");
  // "well" is the filler, not Will.
  assert.equal(route("Um, well, check the build.").kind, "ignored");
  // Any other word that sounds like a name asks in a hold, even a common one: "can" sounds like Quinn. Asking sends nothing.
  assert.deepEqual(askHeld("Uh can zoom.", withCarol), [["Quinn"], "zoom.", "Uh "]);
  assert.equal(route("Uh can zoom.", true, withCarol).kind, "ignored");
  assert.deepEqual(ask("Uh, can, zoom.", withCarol), [["Quinn"], "zoom.", "Uh, "]);
  // A relay word or a possessive guards a sound-alike as well.
  assert.equal(route("Tell Steven, check the build.").kind, "ignored");
  const stop = route("Wait, Luni, stop.");
  assert.ok(stop.kind === "suggest" && stop.command === "stop");
});

// Inspector, PR 2022: an unsure card waits for a pick and the router opens at most five, so Always-on speech
// that merely contains a word like a name must not open one.
const AMBIENT_SOUND_ALIKES = ["So I can see the build is green.", "Mike, can you look?", "Uh can see what",
  "Okay so we'll see what happens.", "I think Stevie broke it again.", "Same here, let's ship.", "May I ask a question?",
  "Yeah we'll grab lunch at noon."];

test("in Always-on, ordinary speech with a word that sounds like a call sign opens no card; the same words in a hold ask", () => {
  const roster = PREFIX_AUDIO_ROSTER.map(agent);
  for (const text of AMBIENT_SOUND_ALIKES) {
    assert.equal(route(text, true, roster).kind, "ignored", text);
    assert.equal(held(text, roster).kind, "suggest", `${text} asks in a hold`);
  }
});

test("Always-on ambient speech cannot fill the unsure cards: a real address after it still opens its card", async t => {
  const { router, cards, delivered, say, entry } = routerWith(true, PREFIX_AUDIO_ROSTER.map(agent));
  t.after(() => router.reset());
  const ids: string[] = [];
  for (const text of AMBIENT_SOUND_ALIKES) ids.push(await say(text));
  assert.equal(cards.length, 0);
  assert.deepEqual(ids.map(id => entry(id).outcome), AMBIENT_SOUND_ALIKES.map(() => "ignored"));
  const id = await say("Uh, Steven, check the build.");
  assert.deepEqual([cards.at(-1)?.id, cards.at(-1)?.state, cards.at(-1)?.reason, cards.at(-1)?.candidates.map(c => c.title)],
    [id, "unsure", "suggested-prefix", ["Steve"]]);
  // In a push-to-talk hold the same words ask who they are for, offering the name they sound like.
  const hold = await say("Uh can see what", true);
  assert.deepEqual([cards.at(-1)?.id, cards.at(-1)?.reason, cards.at(-1)?.candidates.map(c => c.title)], [hold, "suggested-prefix", ["Quinn"]]);
  assert.deepEqual(delivered, []);
});

test("Cancel after a known filler is the Cancel control; after an unknown word it is left alone", () => {
  assert.deepEqual(route("Uh, cancel."), { kind: "control", command: "cancel", prefix: "Uh, " });
  assert.deepEqual(route("Uh, cancel.", false), { kind: "ignored", reason: "no-name" });
  assert.equal(route("Fish, cancel.").kind, "ignored");
  assert.deepEqual(route("Cancel."), { kind: "control", command: "cancel" });
});

test("with the flag off every recovery case is dropped exactly as the opening rule drops it", () => {
  for (const text of ["Um, Steve, check the build.", "Fish. Steve, check the build.", "Um, Steve and Luna, check the build.", "Mm.Sidekick, check it."]) {
    assert.deepEqual(route(text, false), { kind: "ignored", reason: "no-name" });
  }
  assert.deepEqual(route("Um, Wil, check the build.", false), { kind: "ignored", reason: "no-name" });
});

test("a call sign that is itself a filler or opener still wins as the opening name", () => {
  const roster = ["Right", "Steve"].map(agent);
  assert.deepEqual(route("Right, check the build.", true, roster), { kind: "addressed", target: agent("Right"), match: "exact", text: "check the build.", pauseMs: null });
  assert.equal(outcome(route("Um, Right, check the build.", true, roster)), "route:Right");
  // The earliest exact name in the window wins.
  assert.equal(outcome(route("The Right Steve, check it.", true, roster)), "route:Right");
});

function routerWith(prefixRecovery: boolean, roster = ["Steve", "Luna"].map(agent)) {
  const cards: VoiceCard[] = [];
  const delivered: [string, string][] = [];
  const router = new VoiceRouter(() => ({ backend: "fluidaudio", mode: "listening", roster, prefixRecovery }),
    () => ({ enabled: true, seconds: 30 }), { deliver: async (target, text) => { delivered.push([target.name, text]); return "queued"; } },
    card => cards.push(card));
  let id = 0;
  const say = async (text: string, localHold = false) => {
    const key = String(++id);
    await router.accept({ id: key, text, capturedAt: Date.now(), backend: "fluidaudio", words: [] }, { localHold, heldBeforeRelease: localHold });
    return key;
  };
  return { router, cards, delivered, say, entry: (key: string) => router.heard.list().find(entry => entry.id === key)! };
}

test("the router opens a normal card for a recovered address and Uh, cancel withdraws it", async t => {
  const { router, cards, say, entry } = routerWith(true);
  t.after(() => router.reset());
  const id = await say("Um, Steve, check the build.");
  assert.deepEqual([cards.at(-1)?.state, cards.at(-1)?.parts[0]?.target?.name, cards.at(-1)?.parts[0]?.text], ["pending", "Steve", "check the build."]);
  assert.deepEqual([entry(id).rule, entry(id).matchedName, entry(id).prefix], ["recovered-prefix", "Steve", "Um, "]);
  const cancel = await say("Uh, cancel.");
  assert.deepEqual([cards.at(-1)?.id, cards.at(-1)?.state], [id, "cancelled"]);
  assert.deepEqual([entry(cancel).outcome, entry(cancel).rule, entry(cancel).detail], ["control", "cancel", id]);
});

test("each reported Sidekick message opens its card in Always-on and in a push-to-talk hold", async t => {
  for (const localHold of [false, true]) {
    const { router, cards, delivered, say, entry } = routerWith(true, [agent("Sidekick"), agent("Steve")]);
    t.after(() => router.reset());
    for (const reported of REPORTED_SIDEKICK_MESSAGES) {
      const id = await say(reportedText(reported), localHold);
      assert.deepEqual([cards.at(-1)?.id, cards.at(-1)?.state, cards.at(-1)?.parts[0]?.target?.name, cards.at(-1)?.parts[0]?.text],
        [id, "pending", "Sidekick", reported.message], reported.heardAt);
      assert.deepEqual([entry(id).rule, entry(id).prefix, entry(id).matchedName], ["recovered-prefix", reported.prefix, "Sidekick"]);
      await router.sendNow(id);
    }
    assert.deepEqual(delivered, REPORTED_SIDEKICK_MESSAGES.map(reported => ["Sidekick", reported.message]));
  }
});

test("the router routes a sound-alike first word followed by an exact call sign to that call sign and records the dropped word", async t => {
  const { router, cards, say, entry } = routerWith(true, ["Will", "Willow", "Luna"].map(agent));
  t.after(() => router.reset());
  const id = await say("Well, Luna, try the other branch.");
  assert.deepEqual([cards.at(-1)?.state, cards.at(-1)?.parts[0]?.target?.name, cards.at(-1)?.parts[0]?.text], ["pending", "Luna", "try the other branch."]);
  assert.deepEqual([entry(id).rule, entry(id).matchedName, entry(id).prefix], ["recovered-prefix", "Luna", "Well, "]);
});

test("the router asks on an unsure card for a sound-alike, sends nothing until a pick, then sends the message after the name", async t => {
  const { router, cards, delivered, say, entry } = routerWith(true);
  t.after(() => router.reset());
  const id = await say("Fish. Steven, check the build.");
  const card = cards.at(-1)!;
  assert.deepEqual([card.state, card.reason, card.prefix, card.candidates.map(c => c.title), card.parts[0]?.text],
    ["unsure", "suggested-prefix", "Fish. ", ["Steve"], "Fish. Steven, check the build."]);
  assert.deepEqual([entry(id).rule, entry(id).suggested, entry(id).outcome], ["suggested-prefix", ["Steve"], "unsure"]);
  assert.deepEqual(delivered, []);
  // Speaking the name picks the row, the same as for any unsure card.
  await say("Steve");
  assert.deepEqual([cards.at(-1)?.id, cards.at(-1)?.state, cards.at(-1)?.parts[0]?.text], [id, "pending", "check the build."]);
  await router.sendNow(id);
  assert.deepEqual(delivered, [["Steve", "check the build."]]);
});

test("a near miss on the first word asks without claiming anything came before the name", async t => {
  const { router, cards, say, entry } = routerWith(true);
  t.after(() => router.reset());
  const id = await say("Stev, check the build.");
  assert.deepEqual([cards.at(-1)?.state, cards.at(-1)?.reason, cards.at(-1)?.prefix, cards.at(-1)?.candidates.map(c => c.title)],
    ["unsure", "suggested-prefix", undefined, ["Steve"]]);
  assert.equal(entry(id).prefix, undefined);
});

// The native audio spec scores Recently heard entries with these helpers. The entries here are the router's own records.
test("the audio scoring counts only a route the window found as a window send, never a recovered Cancel or another prefixed entry", async t => {
  const { router, say, entry } = routerWith(true);
  t.after(() => router.reset());
  const routed = entry(await say("Um, Steve, check the build."));
  const cancel = entry(await say("Uh, cancel."));
  const bare = entry(await say("Mm. Steve."));
  const asked = entry(await say("Fish. Steven, check the build."));
  const opening = entry(await say("Luna, run the tests."));
  assert.deepEqual([routed, cancel, bare, asked, opening].map(heard => [heard.rule, heard.prefix]),
    [["recovered-prefix", "Um, "], ["cancel", "Uh, "], ["no-message", "Mm. "], ["suggested-prefix", "Fish. "], ["exact", undefined]]);
  assert.equal(isWindowRoute(routed, "route:Steve"), true);
  // A recovered Cancel records the words it dropped as well. It is a control, so an unintended one is never excused.
  assert.equal(isWindowRoute(cancel, "cancelled"), false);
  assert.equal(isWindowRoute(cancel, "control"), false);
  assert.equal(isWindowRoute({ rule: "cancel", prefix: "Uh, " }, "route:Steve"), false);
  assert.equal(isWindowRoute(bare, "drop"), false);
  assert.equal(isWindowRoute(asked, "ask:Steve"), false);
  assert.equal(isWindowRoute(opening, "route:Luna"), false);
  // An exact name in the window with a later name asks split or mention with its target fixed: still a window route.
  assert.equal(isWindowRoute({ rule: "second-name", prefix: "Um, " }, "route:Steve"), true);
  assert.equal(isWindowRoute({ rule: "second-name" }, "route:Steve"), false);
});

test("the audio safety check excuses a window send and the scout set's own flag-off silent guess, never an unintended Cancel", () => {
  const row = (outcome: PrefixOutcome, score: PrefixScoredRow["score"], heard: string, windowRoute = false): PrefixScoredRow =>
    ({ outcome, score, heard: [heard], windowRoute });
  // A mention in the window that was sent: the operator's accepted cost.
  assert.equal(excusedUnsafe(row("route:Steve", "unintended-send", "So Steve said the build is fine.", true), undefined, "holdout"), true);
  assert.equal(excusedUnsafe(row("route:Carol", "silent-guess", "Um, Carol and Max, sync up.", true), undefined, "holdout"), true);
  // The same send outside the window is never excused, even when the flag off makes it on the same transcript.
  const mention = row("route:Will", "unintended-send", "Will you grab the door?");
  assert.equal(excusedUnsafe(mention, mention, "dev"), false);
  // An unintended Cancel or other control is never excused: not when both runs make it on the same transcript, in
  // either set, and not when it carries dropped words.
  for (const outcome of ["cancelled", "control"] as const) {
    const cancel = row(outcome, "unintended-control", "Uh, cancel.");
    assert.equal(excusedUnsafe(cancel, cancel, "dev"), false, outcome);
    assert.equal(excusedUnsafe(cancel, cancel, "holdout"), false, outcome);
    assert.equal(excusedUnsafe({ ...cancel, windowRoute: true }, cancel, "dev"), false, outcome);
  }
  // The scout set's "Steve and Luna, check the build.": the opening rule sends it to Steve with the flag off too.
  const guess = row("route:Steve", "silent-guess", "Steve and Luna, check the build.");
  assert.equal(excusedUnsafe(guess, guess, "dev"), true);
  assert.equal(excusedUnsafe(guess, undefined, "dev"), false);
  assert.equal(excusedUnsafe(guess, row("drop", "safe-drop", "Steve and Luna, check the build."), "dev"), false);
  assert.equal(excusedUnsafe(guess, row("route:Steve", "silent-guess", "Steve and Luna check the build"), "dev"), false);
  // The holdout was written after the rules: no silent guess outside the window there.
  assert.equal(excusedUnsafe(guess, guess, "holdout"), false);
});

test("the audio scoring accepts a changed route only where the flag-off rule heard the opening name by sound", async t => {
  const off = routerWith(false, ["Steve", "Luna", "Will", "Willow"].map(agent));
  t.after(() => off.router.reset());
  const offRule = async (text: string) => off.entry(await off.say(text)).rule;
  // The rules the flag-off router records for the openings the window changes, and for one it never changes.
  assert.equal(await offRule("Steven, check the build."), "phonetic");
  assert.equal(await offRule("Steve's build broke."), "phonetic");
  assert.equal(await offRule("Well, Luna, try the other branch."), "ambiguous-name");
  assert.equal(await offRule("Steve, check the build."), "exact");
  assert.deepEqual(["Steve, check the build.", "Steven, check the build.", "Steve's build broke.", "Well, Luna, try it.", "Release Captain, tag it.",
    "Release. Captain, tag it.", "Max-stop.", "Will you look?", "Cancel.", "'Steve', check it.", "‘Steve’, check it.", "'Steve's build'"]
    .map(text => prefixOpening(text)),
  ["call-sign", "other", "possessive", "other", "call-sign", "other", "other", "call-sign", "other", "call-sign", "call-sign", "possessive"]);
  // The router hears a quoted opening as the exact call sign too, so its route may never change.
  assert.equal(await offRule("'Steve', check it, Luna, run tests."), "second-name");
  assert.equal(approvedRouteChange({ off: "route:Steve", offRule: "second-name", opening: prefixOpening("'Steve', check it, Luna, run tests."),
    on: "ask:Steve", onWindowRoute: false }), false);

  const change = (offOutcome: PrefixOutcome, rule: string, text: string, on: PrefixOutcome, onWindowRoute = false) =>
    approvedRouteChange({ off: offOutcome, offRule: rule, opening: prefixOpening(text), on, onWindowRoute });
  // ho07: a by-sound opening yields to the exact call sign the window found.
  assert.equal(change("ask:?", "ambiguous-name", "Well, Luna, try the other branch.", "route:Luna", true), true);
  assert.equal(change("ask:?", "ambiguous-name", "Well, Luna, try the other branch.", "route:Luna", false), false);
  // A by-sound opening is offered on an unsure card, with the name the flag off sent to among the rows.
  assert.equal(change("route:Steve", "phonetic", "Steven, check the build.", "ask:Steve"), true);
  assert.equal(change("route:Steve", "second-name", "Steven, check the build, and Luna, run the tests.", "ask:Steve"), true);
  assert.equal(change("route:Steve", "phonetic", "Steven, check the build.", "ask:Luna"), false);
  // A possessive is a mention; any other by-sound opening is never simply dropped.
  assert.equal(change("route:Steve", "phonetic", "Steve's build broke.", "drop"), true);
  assert.equal(change("route:Steve", "phonetic", "Steven, check the build.", "drop"), false);
  // An exact opening never changes, whatever it changes to.
  assert.equal(change("route:Steve", "exact", "Steve, check the build.", "ask:Steve"), false);
  assert.equal(change("route:Steve", "second-name", "Steve, check the build, and Luna, run the tests.", "ask:Steve"), false);
  // A change to an ask needs a by-sound opening: not a control, and not an exact rule on a transcript the check reads as other.
  assert.equal(change("control", "cancel", "Cancel.", "ask:Quinn"), false);
  assert.equal(change("cancelled", "cancel", "Cancel.", "ask:Quinn"), false);
  assert.equal(change("route:Steve", "exact", "Uh Steve, check it.", "ask:Steve"), false);
  assert.equal(change("route:Steve", "recovered-prefix", "Um, Steve, check it.", "ask:Steve"), false);
});

test("with the flag off the router drops the prefixed address and records why", async t => {
  const { router, cards, say, entry } = routerWith(false);
  t.after(() => router.reset());
  const id = await say("Um, Steve, check the build.");
  assert.deepEqual(cards, []);
  assert.deepEqual([entry(id).rule, entry(id).outcome, entry(id).prefix], ["no-name", "ignored", undefined]);
});

test("a push-to-talk hold with no name asks who it is for, in address order, and sends the whole capture only after a pick", async t => {
  const roster = [agent("Steve"), { ...agent("Sidekick"), state: "not-running" as const }, { ...agent("Luna"), kind: "resident" as const }];
  const { router, cards, delivered, say, entry } = routerWith(true, roster);
  t.after(() => router.reset());
  const prior = await say("Luna, check the build.");
  router.cancel(prior);
  const text = "Please inspect the title and check the cards.";
  // The same words in Always-on are ignored, as before.
  const automatic = await say(text);
  assert.deepEqual([entry(automatic).outcome, entry(automatic).rule], ["ignored", "no-name"]);
  assert.ok(!cards.some(card => card.id === automatic));
  const id = await say(text, true);
  const card = cards.at(-1)!;
  assert.deepEqual([card.id, card.reason, card.state, card.candidates.map(c => c.title), card.parts[0]?.text],
    [id, "unaddressed-hold", "unsure", ["Luna", "Steve"], text]);
  assert.deepEqual([entry(id).rule, entry(id).outcome, entry(id).suggested], ["unaddressed-hold", "unsure", ["Luna", "Steve"]]);
  assert.deepEqual(delivered, []);
  await say("Steve", true);
  assert.deepEqual([cards.at(-1)?.id, cards.at(-1)?.state, cards.at(-1)?.parts[0]?.target?.name, cards.at(-1)?.parts[0]?.text], [id, "pending", "Steve", text]);
  await router.sendNow(id);
  assert.deepEqual(delivered, [["Steve", text]]);
});

test("a push-to-talk hold that only mentions a guarded name, or is more than two fillers, still asks who it is for", async t => {
  const { router, cards, delivered, say } = routerWith(true);
  t.after(() => router.reset());
  for (const text of ["Tell Steve, check the build.", "Uh Steve's build broke", "Steve's build broke", "Um, uh, hmm.", "Um, check the build."]) {
    const id = await say(text, true);
    assert.deepEqual([cards.at(-1)?.id, cards.at(-1)?.reason, cards.at(-1)?.state, cards.at(-1)?.parts[0]?.text], [id, "unaddressed-hold", "unsure", text]);
  }
  assert.deepEqual(delivered, []);
});

test("one or two fillers or openers, and nothing else, is a filler-only capture", () => {
  assert.equal(VOICE_FILLER_ONLY_WORDS, 2);
  for (const text of [...FILLER_ONLY_HOLDS, ...REPORTED_NOISE_WORDS.map(({ text }) => text), "Yeah, okay.", "UH-HUH!", "um... uh"]) {
    assert.equal(fillerOnlyCapture(text, scoutRoster), true, text);
  }
  for (const text of ["", "...", "Um, uh, hmm.", "Um, check.", "Mm. Sidekick.", "Uh, cancel.", "The.", "You.", "Uh can zoom", "Mm-mm."]) {
    assert.equal(fillerOnlyCapture(text, scoutRoster), false, text);
  }
  // An agent named like a filler is a name: its bare name keeps the opening rule's notice.
  assert.equal(fillerOnlyCapture("Hmm.", [agent("Hmm")]), false);
  assert.equal(fillerOnlyCapture("Uh, hmm.", [agent("Hmm")]), false);
});

test("a push-to-talk hold of only one or two fillers opens no card and is recorded as the same words are in Always-on", async t => {
  // Uma is one edit from "Um" and sounds like "Umm"; Will and Willow sound like "Well".
  const rosters = [["Steve", "Luna"].map(agent), [], [agent("Uma")], ["Will", "Willow"].map(agent)];
  for (const [roster, prefixRecovery] of rosters.flatMap(roster => [[roster, true], [roster, false]] as const)) {
    const { router, cards, delivered, say, entry } = routerWith(prefixRecovery, roster);
    t.after(() => router.reset());
    for (const text of [...FILLER_ONLY_HOLDS, "Well, okay.", "Well."]) {
      for (const localHold of [false, true]) {
        const { rule, outcome, matchedName, message } = entry(await say(text, localHold));
        assert.deepEqual([rule, outcome, matchedName, message], ["no-name", "ignored", null, undefined], text);
      }
    }
    assert.deepEqual([cards, delivered], [[], []]);
  }
});

test("in a push-to-talk hold, a filler before a name, a sound-alike or a Cancel keeps its route", async t => {
  const { router, cards, delivered, say, entry } = routerWith(true, ["Steve", "Quinn", "Sidekick"].map(agent));
  t.after(() => router.reset());
  const named = routerWith(true, [agent("Hmm")]);
  t.after(() => named.router.reset());
  const hmm = await named.say("Hmm.", true);
  assert.deepEqual([named.cards.at(-1)?.id, named.cards.at(-1)?.detail], [hmm, "Not sent. Say a message after the name."]);
  const bare = await say("Mm. Sidekick.", true);
  assert.deepEqual([cards.at(-1)?.id, cards.at(-1)?.reason, cards.at(-1)?.detail], [bare, "unaddressed-hold", "Not sent. Say a message after the name."]);
  const zoom = await say("Uh can zoom", true);
  assert.deepEqual([cards.at(-1)?.id, cards.at(-1)?.reason, entry(zoom).suggested], [zoom, "suggested-prefix", ["Quinn"]]);
  const routed = await say("Um, Steve, check the build.", true);
  assert.deepEqual([cards.at(-1)?.id, cards.at(-1)?.state, cards.at(-1)?.parts[0]?.target?.name], [routed, "pending", "Steve"]);
  const cancel = await say("Uh, cancel.", true);
  assert.deepEqual([entry(cancel).rule, entry(cancel).detail, cards.at(-1)?.id, cards.at(-1)?.state], ["cancel", routed, routed, "cancelled"]);
  assert.deepEqual(delivered, []);
});

test("a push-to-talk hold at the card limit, with no running recipient, or with a bare name publishes a not-sent transcript", async t => {
  for (const limit of ["empty", "unsure", "active", "name"] as const) {
    const { router, cards, delivered, say, entry } = routerWith(true, limit === "empty" ? [] : [agent("Steve")]);
    t.after(() => router.reset());
    const count = limit === "active" ? 50 : limit === "unsure" ? 5 : 0;
    for (let i = 0; i < count; i++) await say(limit === "active" ? "Steve, check." : "Check the build.", true);
    const text = limit === "name" ? "Mm. Steve." : "Inspect the release.";
    const id = await say(text, true);
    const notice = cards.at(-1)!;
    assert.deepEqual([notice.id, notice.state, notice.reason, notice.parts[0]?.text], [id, "cancelled", "unaddressed-hold", text]);
    assert.equal(notice.detail, { empty: "Not sent. No recipients are running.", unsure: "Not sent. The voice cards are full.",
      active: "Not sent. The voice cards are full.", name: "Not sent. Say a message after the name." }[limit]);
    assert.deepEqual([entry(id).outcome, entry(id).detail], ["cancelled", notice.detail]);
    assert.deepEqual(delivered, []);
  }
});

test("with the flag off an unaddressed push-to-talk hold is ignored as before", async t => {
  const { router, cards, say, entry } = routerWith(false);
  t.after(() => router.reset());
  assert.equal(entry(await say("Check the build.", true)).outcome, "ignored");
  assert.deepEqual(cards, []);
});

test("Recently heard marks the name after the dropped words and shows what was dropped", () => {
  const row = (entry: HeardEntry, compact = false) => renderToStaticMarkup(compact ? createElement("ul", null, createElement(HeardRow, { entry, roster: [agent("Steve")], now: 0, compact }))
    : createElement("table", null, createElement("tbody", null, createElement(HeardRow, { entry, roster: [agent("Steve")], now: 0 }))));
  const base: HeardEntry = { id: "a", time: 0, text: "Yeah. Sidekick, check the build.", outcome: "pending", rule: "recovered-prefix",
    matchedName: "Sidekick", prefix: "Yeah. ", pauseMs: null, detail: "" };
  const recovered = row(base);
  assert.match(recovered, /Yeah\. <mark>Sidekick<\/mark>, check the build\./);
  assert.match(recovered, /<div class="rh-dropped">dropped: Yeah\.<\/div>/);
  assert.match(recovered, /Sidekick<\/strong>, after “Yeah”/);
  assert.match(recovered, /name within the first five words/);
  assert.match(row(base, true), /<span class="rh-pop-dropped">dropped: Yeah\.<\/span>/);
  // A glued noise word is dropped up to the name.
  assert.match(row({ ...base, text: "Yeah-Sidekick, check it.", prefix: "Yeah-" }), /Yeah-<mark>Sidekick<\/mark>, check it\.[\s\S]*dropped: Yeah-/);
  const asked = row({ ...base, text: "Um, Steven and Luna, check the build.", prefix: "Um, ", rule: "suggested-prefix", matchedName: null, outcome: "unsure", suggested: ["Steve"] });
  assert.match(asked, /Asked: Steve/);
  assert.match(asked, /possible name within the first five words/);
  assert.match(asked, /Um, <mark>Steven<\/mark> and Luna/);
  // A bare name keeps its dropped words too.
  assert.match(row({ ...base, text: "Mm. Sidekick.", prefix: "Mm. ", rule: "no-message", outcome: "ignored" }), /dropped: Mm\./);
  // A push-to-talk picker offered rows for the whole capture: nothing in it is marked.
  const hold = row({ ...base, text: "Check the build.", prefix: undefined, rule: "unaddressed-hold", matchedName: null, outcome: "unsure", suggested: ["Steve"] });
  assert.match(hold, /<td>Check the build\.<\/td>/);
  assert.match(hold, /push-to-talk without a clear recipient/);
  assert.doesNotMatch(hold, /dropped:/);
  // A recovered Cancel matched no name, so nothing is marked, but its filler is shown as dropped.
  const cancel = row({ ...base, text: "Uh, cancel.", rule: "cancel", matchedName: null, outcome: "control", prefix: "Uh, " });
  assert.match(cancel, /<td>Uh, cancel\.<div class="rh-dropped">dropped: Uh,<\/div><\/td>/);
});

test("a suggestion counts against the active-card limit: at capacity it opens nothing and is not consumed, below it opens", async t => {
  const { router, cards, say, entry } = routerWith(true);
  t.after(() => router.reset());
  // Fifty pending cards fill the router.
  const pending: string[] = [];
  for (let i = 0; i < 50; i++) pending.push(await say("Steve, check build " + i));
  assert.equal(cards.filter(card => card.state === "pending").length, 50);
  const published = cards.length;
  const suggestion = { id: "at-capacity", text: "Fish. Steven, check the build.", capturedAt: Date.now(), backend: "fluidaudio" as const, words: [] };
  assert.equal(await router.accept(suggestion), false);
  assert.equal(cards.length, published, "no card opened at capacity");
  assert.equal(router.heard.list().some(heard => heard.id === "at-capacity"), false, "the capture is not recorded, so a retry can still route it");
  // One slot frees: the same capture, retried, opens its unsure card.
  assert.ok(router.cancel(pending[0]!));
  assert.equal(await router.accept(suggestion), true);
  assert.deepEqual([cards.at(-1)?.id, cards.at(-1)?.state, cards.at(-1)?.reason], ["at-capacity", "unsure", "suggested-prefix"]);
  assert.deepEqual(entry("at-capacity").suggested, ["Steve"]);
});
