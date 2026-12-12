import assert from "node:assert/strict";
import { test } from "node:test";
import { routeUtterance, VoiceUtteranceSchema, type VoiceCard, type VoiceUtterance } from "../src/shared/voice-routing.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";

function agent(name: string): SpokenName {
  return { name, key: "resident:" + name, kind: "resident", taskId: null, sessionId: null,
    role: "Review builds", colorId: null, agent: "claude", state: "running" };
}
const stopped = (name: string): SpokenName => ({ ...agent(name), state: "not-running" });
const route = (text: string, names = ["Will", "Steve"], words: VoiceUtterance["words"] = [], unsureCards: VoiceCard[] = []) =>
  routeUtterance(VoiceUtteranceSchema.parse({ id: "one", capturedAt: 1, text, words, backend: "fluidaudio" }),
    { roster: names.map(agent), unsureCards });

test("the exact first word addresses Will with absent, adjacent, paused or overlapping timings", () => {
  for (const gap of [null, 0, 250, -80]) {
    for (const [text, body, nextWord] of [["Will you grab the door", "you grab the door", "you"], ["“wILL,”  Grab   the door!", "Grab   the door!", "Grab"]] as const) {
      const words = gap === null ? [] : [{ text: "Will", startMs: 0, endMs: 100 }, { text: nextWord, startMs: 100 + gap, endMs: 400 }];
      assert.deepEqual(route(text, undefined, words), { kind: "addressed", target: agent("Will"), match: "exact", text: body, pauseMs: gap });
    }
  }
});

test("a shared name uses the only running entry for openings, later splits and recovered addresses", () => {
  const steve = agent("Steve");
  const alice = agent("Alice");
  const roster = [stopped("STEVE"), alice, { ...agent("ALICE"), state: "hibernated" as const }, steve];
  const decide = (text: string) => routeUtterance(
    VoiceUtteranceSchema.parse({ id: "shared", capturedAt: 1, text, backend: "fluidaudio" }), { roster, prefixRecovery: true });
  for (const text of ["Steve, review", "Um, Steve, review"]) {
    const decision = decide(text);
    assert.ok(decision.kind === "addressed", text);
    assert.equal(decision.target, steve);
    assert.equal(decision.match, "exact");
  }
  // A sound-alike opening resolves to the same entry: sent by the opening rule, offered on an unsure card by the address window.
  const soundAlike = routeUtterance(VoiceUtteranceSchema.parse({ id: "shared", capturedAt: 1, text: "Steven, review", backend: "fluidaudio" }), { roster });
  assert.ok(soundAlike.kind === "addressed" && soundAlike.target === steve && soundAlike.match === "phonetic");
  assert.deepEqual(decide("Steven, review"), { kind: "suggest", candidates: [steve], text: "review", prefix: "", pauseMs: null });
  const split = decide("Steve, check the build, and Alice, review");
  assert.ok(split.kind === "needs-model" && split.reason === "second-name");
  assert.equal(split.target, steve);
  assert.deepEqual(split.candidates, [steve, alice]);
  assert.deepEqual(split.splits, [{ target: alice, at: 28, head: "check the build", tail: "review" }]);
  // In the address window the first name wins, here Steve's sole running entry, exactly as the opening rule reads it.
  const recovered = decide("Um, Steve and Alice, review");
  assert.ok(recovered.kind === "addressed" && recovered.prefix === "Um, ");
  assert.equal(recovered.target, steve);
  assert.equal(recovered.text, decide("Steve and Alice, review").kind === "addressed" ? "and Alice, review" : null);
});

test("an agent that cannot take a message is never a choice or a second target beside one that can", () => {
  const steve = agent("Steve");
  const homer = stopped("Homer");
  const decide = (text: string, roster: SpokenName[], prefixRecovery = false) => routeUtterance(
    VoiceUtteranceSchema.parse({ id: "routable", capturedAt: 1, text, backend: "fluidaudio" }), { roster, prefixRecovery });
  // A later name only a stopped agent answers to stays in the message, as if it were not a roster name.
  for (const text of ["Steve, check the build, and Homer, review the PR", "Steve, ask Homer about the build"]) {
    assert.deepEqual(decide(text, [steve, homer]), { kind: "addressed", target: steve, match: "exact", text: text.slice(7), pauseMs: null });
  }
  // A stopped longest name keeps its words, so a running name that prefixes it is not split out of it.
  const prefixed = "Steve, check the build, and Release Captain, tag it";
  assert.deepEqual(decide(prefixed, [steve, agent("Release"), stopped("Release Captain")]),
    { kind: "addressed", target: steve, match: "exact", text: prefixed.slice(7), pauseMs: null });
  for (const text of ["Steve, check the build, and Release Captain", "Steve, check the build, Release Captain."]) {
    const whole = decide(text, [steve, agent("Release"), stopped("Release Captain")]);
    assert.ok(whole.kind === "addressed" && whole.target === steve && whole.text === text.slice(7), text);
  }
  const shorterStopped = decide(prefixed, [steve, stopped("Release"), agent("Release Captain")]);
  assert.ok(shorterStopped.kind === "needs-model" && shorterStopped.reason === "second-name");
  assert.deepEqual(shorterStopped.splits.map(split => [split.target.name, split.tail, split.ambiguousTarget]), [["Release Captain", "tag it", undefined]]);
  const recovered = decide("Um, Steve, check the build, and Homer, review the PR", [steve, homer], true);
  assert.ok(recovered.kind === "addressed" && recovered.target === steve && recovered.prefix === "Um, ");
  // Two agents that can take it still ask, a hibernated one included, and a stopped first name stays fixed.
  for (const other of [agent("Homer"), { ...homer, state: "hibernated" as const }]) {
    const split = decide("Steve, check the build, and Homer, review the PR", [steve, other]);
    assert.ok(split.kind === "needs-model" && split.reason === "second-name");
    assert.deepEqual(split.candidates, [steve, other]);
  }
  const first = decide("Homer, check the build, and Steve, review the PR", [steve, homer]);
  assert.ok(first.kind === "needs-model" && first.reason === "second-name" && first.target === homer);
  assert.equal(decide("Homer, review the PR", [steve, homer]).kind, "addressed");
  // A shared name: the sole running owner, else the owners that can take it, else every owner.
  const sleeping = { ...agent("Sidekick"), key: "task:sleeping", state: "hibernated" as const };
  const resident = stopped("Sidekick");
  const addressed = decide("Sidekick, check the build", [resident, sleeping]);
  assert.ok(addressed.kind === "addressed" && addressed.target === sleeping);
  const twoRunning = [resident, { ...agent("Sidekick"), key: "task:a" }, { ...agent("Sidekick"), key: "task:b" }];
  const asked = decide("Sidekick, check the build", twoRunning);
  assert.ok(asked.kind === "needs-model" && asked.reason === "ambiguous-name");
  assert.deepEqual(asked.candidates, twoRunning.slice(1));
  const allStopped = [resident, { ...resident, key: "task:old" }];
  const none = decide("Sidekick, check the build", allStopped);
  assert.ok(none.kind === "needs-model" && none.reason === "ambiguous-name");
  assert.deepEqual(none.candidates, allStopped);
});

test("Will and Willow stay ambiguous for a phonetic match when only Will is running", () => {
  const roster = [agent("Will"), stopped("Willow")];
  const decision = routeUtterance(VoiceUtteranceSchema.parse({
    id: "sound", capturedAt: 1, text: "Well, review", backend: "fluidaudio",
  }), { roster });
  assert.ok(decision.kind === "needs-model" && decision.reason === "ambiguous-name");
  assert.equal(decision.match, "phonetic");
  assert.deepEqual(decision.candidates, roster);
});

test("a prefix and a later mention alone do not address an agent", () => {
  for (const name of ["Willow", "William"]) assert.equal(route("Will send it", [name]).kind, "ignored");
  assert.equal(route("Please ask Will").kind, "ignored");
});

test("phonetic variants and possessives address Steve, while an exact Steven wins", () => {
  for (const name of ["Steven", "Steve’s", "Stevie"]) {
    const decision = route(name + ", stop");
    assert.deepEqual(decision, { kind: "addressed", target: agent("Steve"), match: "phonetic", command: "stop", text: "stop", pauseMs: null });
  }
  assert.deepEqual(route("Steven review", ["Steve", "Steven"]), {
    kind: "addressed", target: agent("Steven"), match: "exact", text: "review", pauseMs: null,
  });
});

test("an exact first word with a later name asks split or mention, and the first target stays fixed", () => {
  const decision = route("Will, ask Steve about the build");
  assert.equal(decision.kind, "needs-model");
  if (decision.kind !== "needs-model" || decision.reason !== "second-name") return;
  assert.deepEqual(decision.target, agent("Will"));
  assert.equal(decision.match, "exact");
  assert.equal(decision.text, "ask Steve about the build");
  assert.deepEqual(decision.splits, [{ target: agent("Steve"), at: 10, head: "ask", tail: "about the build" }]);
});

test("a split point keeps each message verbatim and drops only what joins them", () => {
  const names = ["Steve", "Alice", "Ezra", "Ruby", "Release Captain"];
  const splits = (text: string) => {
    const decision = route(text, names);
    return decision.kind === "needs-model" && decision.reason === "second-name"
      ? decision.splits.map((split) => [split.target.name, split.head, split.tail])
      : decision.kind;
  };
  assert.deepEqual(splits("Steve, check the build, and Alice, review the PR"), [["Alice", "check the build", "review the PR"]]);
  assert.deepEqual(splits('“Steve,” "check the build", and “Alice,” "review the PR"'), [
    ["Alice", '"check the build"', '"review the PR"'],
  ]);
  assert.equal(splits("Steve, check the build, and Alice, ,,,"), "addressed");
  assert.equal(splits("Steve, ???, and Alice, check"), "addressed");
  assert.deepEqual(splits("Steve, explain C plus plus, and Alice, --force is a flag"),
    [["Alice", "explain C plus plus", "--force is a flag"]]);
  const stop = route("Steve, stop:, and Alice, review the PR", names);
  assert.ok(stop.kind === "needs-model" && stop.reason === "second-name");
  assert.equal(stop.splits[0]?.head, "stop:");
  assert.equal(stop.splits[0]?.commands?.[0], undefined);
  assert.equal(splits("Steve, check the build, and Release, Captain needs help"), "addressed");
  assert.deepEqual(splits("Ezra, check the disk alerts. Also Ruby, vacuum the old tables"),
    [["Ruby", "check the disk alerts.", "vacuum the old tables"]]);
  assert.deepEqual(splits("Steve, ask Release Captain to cut it, then Alice, review"), [
    ["Release Captain", "ask", "to cut it, then Alice, review"],
    ["Alice", "ask Release Captain to cut it", "review"],
  ]);
});

test("a later name with nothing on one side cannot split, so the first target keeps the whole message", () => {
  assert.deepEqual(route("Steve and Will, check the build"), {
    kind: "addressed", target: agent("Steve"), match: "exact", text: "and Will, check the build", pauseMs: null,
  });
  assert.equal(route("Steve, ping Will").kind, "addressed");
});

test("two-word call signs and a subsequent agent name", () => {
  const decision = route("Release Captain, run tests", ["Release Captain"]);
  assert.equal(decision.kind, "addressed");
  if (decision.kind === "addressed") assert.equal(decision.text, "run tests");
  const second = route("Steven, ask Will to review");
  assert.equal(second.kind, "needs-model");
  if (second.kind === "needs-model") {
    assert.equal(second.reason, "second-name");
    assert.deepEqual(second.candidates.map((a) => a.name), ["Steve", "Will"]);
  }
});

test("a two-word call sign ends at the address comma for exact and phonetic matching", () => {
  for (const text of ["Release, Captain needs help", "Release,Captain needs help", "Release , Captain needs help"]) {
    assert.equal(route(text, ["Release Captain"]).kind, "ignored");
    assert.deepEqual(route(text, ["Release Captain", "Release"]), {
      kind: "addressed", target: agent("Release"), match: "exact", text: "Captain needs help", pauseMs: null,
    });
  }
  assert.equal(route("Steven, Captain needs help", ["Steve Captain"]).kind, "ignored");
  assert.equal(route("Steven Captain, run tests", ["Steve Captain"]).kind, "addressed");
});

test("later two-word roster mentions must be on the same side of a comma", () => {
  const roster = ["Steve", "Release Captain"];
  for (const body of ["ship the release, captain.", "ship the release,captain.", "ship the release , captain."]) {
    assert.deepEqual(route("Steven, " + body, roster), {
      kind: "addressed", target: agent("Steve"), match: "phonetic", text: body, pauseMs: null,
    });
  }
  const decision = route("Steven, ask Release Captain for a review.", roster);
  assert.equal(decision.kind, "needs-model");
  if (decision.kind === "needs-model") assert.deepEqual(decision.candidates.map(({ name }) => name), roster);
});

test("punctuation in the gap between two words belongs to the message", () => {
  const names = ["Steve", "Steve Captain", "Release Captain"];
  for (const body of ["??? Captain, run tests", "ask Release ??? Captain"]) {
    assert.deepEqual(route("Steven " + body, names), {
      kind: "addressed", target: agent("Steve"), match: "phonetic", text: body, pauseMs: null,
    });
  }
  assert.deepEqual(route("Steven \t Captain, run tests", names), {
    kind: "addressed", target: agent("Steve Captain"), match: "phonetic", text: "run tests", pauseMs: null,
  });
});

test("a sentence boundary cannot join a two-word address or later mention", () => {
  const names = ["Release Captain"];
  for (const text of ["Release. Captain, stop", "Release “Captain”, stop"]) {
    assert.equal(route(text, names).kind, "ignored", text);
  }
  for (const body of ["ask Release. Captain", "ask Release “Captain”"]) {
    assert.deepEqual(route("Steven " + body, ["Steve", ...names]), {
      kind: "addressed", target: agent("Steve"), match: "phonetic", text: body, pauseMs: null,
    });
  }
  assert.deepEqual(route("Dr. Ada, run tests", ["Dr. Ada"]), {
    kind: "addressed", target: agent("Dr. Ada"), match: "exact", text: "run tests", pauseMs: null,
  });
});

test("the full phonetic call sign wins over a shorter phonetic match in either roster order", () => {
  const names = ["Steve", "Steve Captain"];
  for (const roster of [names, names.toReversed()]) {
    assert.deepEqual(route("Steven Captain, run tests", roster), {
      kind: "addressed", target: agent("Steve Captain"), match: "phonetic", text: "run tests", pauseMs: null,
    });
    assert.deepEqual(route("Steven, Captain needs help", roster), {
      kind: "addressed", target: agent("Steve"), match: "phonetic", text: "Captain needs help", pauseMs: null,
    });
    assert.deepEqual(route("Steven Captain, run tests", [...roster, "Steven"]), {
      kind: "addressed", target: agent("Steven"), match: "exact", text: "Captain, run tests", pauseMs: null,
    });
  }
});

test("weak spelling matches are ignored even when two names are equally close", () => {
  assert.deepEqual(route("Pat go", ["Cat"]), { kind: "ignored", reason: "near-miss", closest: "Cat" });
  for (const text of ["fill in the form", "till tomorrow"]) {
    assert.deepEqual(route(text, ["Will", "Bill"]), { kind: "ignored", reason: "near-miss" });
  }
  assert.deepEqual(route("Morning everyone"), { kind: "ignored", reason: "no-name" });
});

test("a bare cancel and a bare candidate name take precedence over addressing", () => {
  const unsure: VoiceCard = { id: "open", state: "unsure", parts: [], deadline: null, reason: "ambiguous-name", openQuestions: 0,
    candidates: [{ kind: "agent", id: "resident:Will", title: "Will", detail: "builds" }] };
  assert.deepEqual(route("Cancel!", ["Cancel"], [], [unsure]), { kind: "control", command: "cancel" });
  assert.deepEqual(route("Will.", undefined, [], [unsure]), { kind: "control", command: "pick", cardId: "open", candidateId: "resident:Will" });
  assert.equal(route("Will, ship it.", undefined, [], [unsure]).kind, "addressed");
});

test("punctuation around the address stays separate from the quoted message", () => {
  for (const [text, body] of [
    ["Will,,,ship it", ",,ship it"],
    ['"Will,"",ship it"', '",ship it"'],
    ['Will,"ship it"', '"ship it"'],
    ["Will,‘ship it’", "‘ship it’"],
    ["Will,' ship it '", "' ship it '"],
    ['"Will","ship it"', '"ship it"'],
    ['"Will"!,"ship it"', '"ship it"'],
    ['"Will,""ship it"', '"ship it"'],
    ["“Will,”  “ship   it!”", "“ship   it!”"],
    ["“Will,  ” “ship   it!”", "“ship   it!”"],
    ["“ Will ”, “ship   it!”", "“ship   it!”"],
    ["“ Will ”,,,", ",,"],
    ["“ Will ” ,,,", ",,"],
    ["“ Will ” , “ship it”", "“ship it”"],
    ['「“Will,  ”  」 "ship it"', '"ship it"'],
    ["“Will,  “ship it”", "“ship it”"],
    ["“Will,”, ???", "???"],
    ['「“Will,”」"ship it"', '"ship it"'],
  ] as const) {
    assert.deepEqual(route(text), { kind: "addressed", target: agent("Will"), match: "exact", text: body, pauseMs: null });
  }
});

test("a matched wrapper ends an address even when the message starts against it", () => {
  for (const [text, name, body, match] of [
    ["“Will”ship it", "Will", "ship it", "exact"],
    ['"Will""ship it"', "Will", '"ship it"', "exact"],
    ["「[Release Captain]」run tests", "Release Captain", "run tests", "exact"],
    ["(Steven)take a look", "Steve", "take a look", "phonetic"],
    ["“O’Neil”call back", "O’Neil", "call back", "exact"], ["‘O’Neil’call back", "O’Neil", "call back", "exact"],
  ] as const) {
    assert.deepEqual(route(text, [name]), { kind: "addressed", match, target: agent(name), text: body, pauseMs: null });
  }
  assert.equal(route("“Willow”ship it", ["Will"]).kind, "ignored");
  const timed = route("“Will”ship it", ["Will"], [
    { text: "Will", startMs: 0, endMs: 100 }, { text: "ship", startMs: 120, endMs: 150 },
  ]);
  assert.equal(timed.kind === "addressed" && timed.pauseMs, 20);
});

test("Release wins the exact first word even when Release Captain is listed first", () => {
  assert.deepEqual(route("Release Captain, run tests", ["Release Captain", "Release"]), {
    kind: "addressed", target: agent("Release"), match: "exact", text: "Captain, run tests", pauseMs: null,
  });
});


test("a bare name without an unsure card has no message", () => {
  for (const text of ["Steve.", "Will?", "Steven,", "Release Captain"]) {
    assert.deepEqual(route(text, ["Steve", "Will", "Release Captain"]), { kind: "ignored", reason: "no-message" });
  }
});

test("a bare multiword call sign can pick a card but sends no message to its prefix", () => {
  const roster = ["Release", "Release Captain"];
  const unsure: VoiceCard = { id: "choice", state: "unsure", parts: [], deadline: null, reason: "ambiguous-name", openQuestions: 0,
    candidates: [{ kind: "agent", id: "captain", title: "Release Captain", detail: "" }] };
  for (const text of ["Release Captain", "RELEASE   Captain?"]) {
    assert.deepEqual(route(text, roster), { kind: "ignored", reason: "no-message" });
    assert.deepEqual(route(text, roster, [], [unsure]), {
      kind: "control", command: "pick", cardId: "choice", candidateId: "captain",
    });
  }
  for (const text of ["“RELEASE   Captain?”", "“ Release Captain? ”", "“ Release Captain ”!"]) {
    assert.deepEqual(route(text, roster, [], [unsure]), { kind: "ignored", reason: "no-message" });
  }
  assert.deepEqual(route("Release, Captain", roster), {
    kind: "addressed", target: agent("Release"), match: "exact", text: "Captain", pauseMs: null,
  });
});

test("an apostrophe inside a candidate name is part of an unquoted pick", () => {
  const card: VoiceCard = { id: "open", state: "unsure", parts: [], deadline: null, reason: "ambiguous-name", openQuestions: 0,
    candidates: [{ kind: "agent", id: "oneil", title: "O’Neil", detail: "" }] };
  assert.deepEqual(route("O’Neil!", ["O’Neil"], [], [card]), { kind: "control", command: "pick", cardId: "open", candidateId: "oneil" });
  assert.deepEqual(route("“O’Neil”!", ["O’Neil"], [], [card]), { kind: "ignored", reason: "no-message" });
});

test("an unmatched address quote and trailing whitespace preserve the first split message", () => {
  const decision = route('Steve", echo ok, and Alice, review    ', ["Steve", "Alice"]);
  assert.ok(decision.kind === "needs-model" && decision.reason === "second-name");
  assert.deepEqual(decision.splits.map(s => [s.head, s.tail]), [['", echo ok', "review"]]);
});

test("the resend command is read after a bare cancel and before every name rule, and an exact first-word name wins over it", () => {
  const roster = ["Cindy", "Luna", "Steve"];
  assert.deepEqual(route("Cancel.", roster), { kind: "control", command: "cancel" });
  // "send" sounds like Cindy: the opening rule alone addressed her by sound, with the message "that to Luna".
  const opening = route("Send the build log to Luna", roster);
  assert.ok(opening.kind === "addressed" && opening.target.name === "Cindy" && opening.match === "phonetic");
  assert.deepEqual(route("Send that to Luna", roster), { kind: "resend", recipient: { kind: "one", target: agent("Luna"), match: "exact" } });
  // "to Luna" is the message's own argument, so the whole message goes to Steve, as it does without the grammar.
  assert.deepEqual(route("Steve, send that last message to Luna", roster),
    { kind: "addressed", target: agent("Steve"), match: "exact", text: "send that last message to Luna", pauseMs: null });
  assert.deepEqual(route("Luna, resend the report", roster), { kind: "addressed", target: agent("Luna"), match: "exact", text: "resend the report", pauseMs: null });
  // A quoted command is text, as a quoted "cancel" is.
  assert.notEqual(route("“Send that to Luna”", roster).kind, "resend");
});

test("a call sign the recognizer splits into two words routes to it, never to a sound-alike or a later name", () => {
  const decide = (text: string, names: string[], context: { prefixRecovery?: boolean; localHold?: boolean } = { prefixRecovery: true, localHold: true }) =>
    routeUtterance(VoiceUtteranceSchema.parse({ id: "split-name", capturedAt: 1, text, backend: "fluidaudio" }), { roster: names.map(agent), ...context });
  const bugfix = agent("Bugfix");
  // The incident rosters: ignored as no-name, offered to Buck (a sound-alike of "Bug"), offered to Fig after dropping "Bug".
  for (const roster of [["Bugfix", "Steve"], ["Bugfix", "Steve", "Sidekick", "Buck"], ["Bugfix", "Steve", "Bob", "Fig"]]) {
    for (const context of [{ prefixRecovery: true, localHold: true }, { prefixRecovery: true }, {}]) {
      assert.deepEqual(decide("Bug fix, check the failing test.", roster, context),
        { kind: "addressed", target: bugfix, match: "exact", text: "check the failing test.", pauseMs: null }, roster.join() + JSON.stringify(context));
    }
  }
  // Case and spaces are ignored, with or without the comma, and the window drops a filler before the name.
  assert.deepEqual(decide("BUG FIX check the failing test", ["Bugfix", "Buck"]),
    { kind: "addressed", target: bugfix, match: "exact", text: "check the failing test", pauseMs: null });
  assert.deepEqual(decide("Um, bug fix, check the failing test.", ["Bugfix", "Fig"]),
    { kind: "addressed", target: bugfix, match: "exact", text: "check the failing test.", pauseMs: null, prefix: "Um, " });
  // A two-word roster name the recognizer writes as one word is the same call sign.
  assert.deepEqual(decide("Releasecaptain, cut the build", ["Release Captain"]),
    { kind: "addressed", target: agent("Release Captain"), match: "exact", text: "cut the build", pauseMs: null });
  // The split name alone is still only the name, with nothing to send.
  assert.deepEqual(decide("Bug fix.", ["Bugfix"], {}), { kind: "ignored", reason: "no-message" });
  // A shorter exact name still wins first, as for any two-word reading: "Bug, fix the test".
  assert.deepEqual(decide("Bug fix the test", ["Bug", "Bugfix"]),
    { kind: "addressed", target: agent("Bug"), match: "exact", text: "fix the test", pauseMs: null });
  // A relay word before the split name still only talks about it.
  assert.equal(decide("Tell bug fix, check the test", ["Bugfix"]).kind, "ignored");
  // Two call signs that differ only by spacing are both the name said: neither is guessed. An exact
  // ambiguous name asks the model nothing and leaves the card unsure; after a prefix it is offered.
  for (const text of ["Bugfix, check the build", "Bug fix, check the build"]) {
    for (const context of [{ prefixRecovery: true, localHold: true }, {}]) {
      assert.deepEqual(decide(text, ["Bugfix", "Bug Fix"], context), { kind: "needs-model", reason: "ambiguous-name", match: "exact", splits: [],
        candidates: [bugfix, agent("Bug Fix")], text: "check the build", pauseMs: null }, text + JSON.stringify(context));
    }
  }
  assert.deepEqual(decide("Um, bug fix, check the build", ["Bugfix", "Bug Fix"]),
    { kind: "suggest", candidates: [bugfix, agent("Bug Fix")], text: "check the build", prefix: "Um, ", pauseMs: null });
  // Such names are one spoken name, as identical ones are: in either roster order both stay candidates
  // while both run, and the sole running one takes the message when the other cannot.
  const anna = agent("Anna");
  const annA = agent("Ann A");
  const collide = (text: string, roster: SpokenName[]) => routeUtterance(
    VoiceUtteranceSchema.parse({ id: "collide", capturedAt: 1, text, backend: "fluidaudio" }), { roster });
  for (const roster of [[anna, annA], [annA, anna]]) {
    for (const text of ["Anna, check the build", "Ann a, check the build"]) {
      const decision = collide(text, roster);
      assert.ok(decision.kind === "needs-model" && decision.reason === "ambiguous-name" && decision.match === "exact", text);
      assert.deepEqual(decision.candidates, roster, text);
    }
  }
  for (const [roster, runner] of [[[stopped("Anna"), annA], annA], [[anna, stopped("Ann A")], anna]] as const) {
    assert.deepEqual(collide("Ann a, check the build", [...roster]), { kind: "addressed", target: runner, match: "exact", text: "check the build", pauseMs: null });
  }
  // A bare split name is still no message, but a shorter exact name it starts with still takes the rest.
  assert.deepEqual(decide("Bug fix", ["Bug", "Bugfix"], {}), { kind: "addressed", target: agent("Bug"), match: "exact", text: "fix", pauseMs: null });
  // The possessive guard reads the split name as it reads the spelled one: with the window it only talks
  // about Bugfix, and without it reaches Bugfix by sound. It is never for a sound-alike of "Bug" such as Buck.
  for (const text of ["Bug fix's build broke", "Bugfix's build broke"]) {
    assert.deepEqual(decide(text, ["Bugfix", "Buck"]), { kind: "ignored", reason: "no-name" }, text);
    assert.deepEqual(decide(text, ["Bugfix", "Buck"], { prefixRecovery: true }), { kind: "ignored", reason: "no-name" }, text);
    assert.deepEqual(decide(text, ["Bugfix", "Buck"], {}), { kind: "addressed", target: bugfix, match: "phonetic", text: "build broke", pauseMs: null }, text);
  }
  // A later split name can start a message of its own, as the spelled name does.
  const later = decide("Steve, check the build, and bug fix, review the test", ["Steve", "Bugfix"], {});
  assert.ok(later.kind === "needs-model" && later.reason === "second-name");
  assert.deepEqual(later.splits.map(split => [split.target.name, split.head, split.tail]), [["Bugfix", "check the build", "review the test"]]);
  // The resend grammar reads the recipient the same way.
  assert.deepEqual(decide("resend that to bug fix", ["Bugfix", "Buck"]), { kind: "resend", recipient: { kind: "one", target: bugfix, match: "exact" } });
});

test("a repeated call sign stays in the message, so a verb-like name keeps its verb", () => {
  for (const [text, names, body] of [
    ["Deploy, deploy to staging", ["Deploy"], "deploy to staging"],
    ["Test test the build", ["Test"], "test the build"],
    ["Steve Steve first one A", ["Steve"], "Steve first one A"],
  ] as const) {
    assert.deepEqual(route(text, [...names]), { kind: "addressed", target: agent(names[0]), match: "exact", text: body, pauseMs: null }, text);
  }
});
