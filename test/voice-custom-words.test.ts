import assert from "node:assert/strict";
import test from "node:test";
import {
  applyCustomWords,
  applyCustomWordsToTimings,
  applyCustomWordsToTranscript,
  customWordSpellingProblem,
  customWordWarnings,
  customWordWarningText,
  DEFAULT_VOICE_CUSTOM_WORDS,
  defaultVoiceCustomWords,
  formatCustomWords,
  importCustomWords,
  StoredVoiceCustomWordsSchema,
  VOICE_CUSTOM_WORD_GUARDS,
  VOICE_CUSTOM_WORDS_MAX,
  VoiceCustomWordListSchema,
  type VoiceCustomWord,
} from "../src/shared/voice-custom-words.ts";
import { readFileSync } from "node:fs";
import { VOICE_FOCUS_TO_FORMS, VOICE_FOCUS_VERB_WORDS } from "../src/shared/voice-focus-verbs.ts";
import { applyVoiceConfigPatch, VOICE_CONFIG_DEFAULTS, VoiceConfigPatchSchema, VoiceConfigSchema } from "../src/shared/voice.ts";

function words(...entries: [string, string[], VoiceCustomWord["boost"]?][]): VoiceCustomWord[] {
  return entries.map(([word, heardAs, boost = "normal"]) => ({ word, heardAs, boost }));
}

const LIST = words(
  ["MySQL", ["my sequel", "my sql"]],
  ["Kubernetes", ["cube a net ease", "kubernetes"]],
  ["kubectl", ["cube control"]],
  ["Postgres", ["post grass"]],
);

test("a heard-as form is replaced by its word, whole words only and case-insensitively", () => {
  assert.equal(applyCustomWords("restart the my sequel server", LIST), "restart the MySQL server");
  assert.equal(applyCustomWords("restart the MY SEQUEL server", LIST), "restart the MySQL server");
  assert.equal(applyCustomWords("deploy to cube a net ease now", LIST), "deploy to Kubernetes now");
  // Never part of a word, and never a sound-alike: there is no fuzzy matching.
  assert.equal(applyCustomWords("my sequels are long", LIST), "my sequels are long");
  assert.equal(applyCustomWords("post grasses", LIST), "post grasses");
  assert.equal(applyCustomWords("my seequel", LIST), "my seequel");
  assert.equal(applyCustomWords("nothing to change", []), "nothing to change");
  // A heard word and a form that differ only in Unicode composition still match, either way round.
  const accents = words(["Café Nord", ["cafe\u0301 nord"]], ["Brûlé", ["brûlé"]]);
  assert.equal(applyCustomWords("meet at caf\u00e9 nord, then", accents), "meet at Café Nord, then");
  assert.equal(applyCustomWords("a bru\u0302le\u0301.", accents), "a Brûlé.");
});

test("surrounding punctuation stays where it was, and marks inside a form break the match", () => {
  assert.equal(applyCustomWords("Is it “My sequel”?", LIST), "Is it “MySQL”?");
  assert.equal(applyCustomWords("Steve, check Post grass, then rest.", LIST), "Steve, check Postgres, then rest.");
  assert.equal(applyCustomWords("(cube control)", LIST), "(kubectl)");
  // A comma between the words is a pause the form does not have.
  assert.equal(applyCustomWords("my, sequel", LIST), "my, sequel");
  // Spacing outside a replaced form is kept exactly.
  assert.equal(applyCustomWords("  use  My sequel\tnow ", LIST), "  use  MySQL\tnow ");
});

test("a word with a capital is written as spelled; an all-lowercase word is capitalized only where it was heard so", () => {
  assert.equal(applyCustomWords("Cube control get pods.", LIST), "Kubectl get pods.");
  assert.equal(applyCustomWords("run cube control get pods", LIST), "run kubectl get pods");
  assert.equal(applyCustomWords("run Cube Control now", LIST), "run Kubectl now");
  assert.equal(applyCustomWords("My sequel is down", LIST), "MySQL is down");
  assert.equal(applyCustomWords("restart my sequel", LIST), "restart MySQL");
  assert.equal(applyCustomWords("the kubernetes cluster", LIST), "the Kubernetes cluster");
  assert.equal(applyCustomWords("my eye phone rang", words(["iPhone", ["eye phone"]])), "my iPhone rang");
  assert.equal(applyCustomWords("Eye phone rang", words(["iPhone", ["eye phone"]])), "iPhone rang");
  assert.equal(applyCustomWords("The Kubernetes cluster", LIST), "The Kubernetes cluster");
  // A heard first character with no case (a digit) leaves the word as typed.
  assert.equal(applyCustomWords("use 3d max", words(["3ds Max", ["3d max"]])), "use 3ds Max");
});

test("+, # and & are part of a spelling, never marks around it", () => {
  const list = words(["C++", ["see plus plus"]], ["Cee", ["c"]], ["C-sharp", ["c#"]], ["Inc.", ["inc."]]);
  assert.equal(applyCustomWords("I write See plus plus.", list), "I write C++.");
  // A form of "c" never matches inside "C++" or "C#", and a form of "C#" matches only it.
  assert.equal(applyCustomWords("C++ and C# and c, too", list), "C++ and C-sharp and Cee, too");
  assert.equal(applyCustomWords("Acme Inc., then", list), "Acme Inc., then");
  const plus = words(["CPP", ["c++"]]);
  assert.equal(applyCustomWords("c++ or c", plus), "CPP or c");
  // A word ending with the mark the heard form ended with does not repeat it.
  assert.equal(applyCustomWords("Acme inc.", words(["Inc.", ["inc"]])), "Acme Inc.");
  assert.equal(applyCustomWords("Acme ink.", words(["Inc.", ["ink"]])), "Acme Inc.");
});

test("a form is compared with every character it allows, so a trailing mark is part of it", () => {
  const dash = words(["C-level", ["c-"]]);
  assert.equal(applyCustomWords("plain c here", dash), "plain c here");
  assert.equal(applyCustomWords("the c- suite", dash), "the C-level suite");
  assert.equal(applyCustomWords("the c-, again", dash), "the C-level, again");
  const dotted = words(["Inc.", ["inc."]]);
  assert.equal(applyCustomWords("Acme inc", dotted), "Acme inc");
  assert.equal(applyCustomWords("Acme Inc., then", dotted), "Acme Inc., then");
  const apostrophe = words(["Doherty", ["do'"]]);
  assert.equal(applyCustomWords("do it, do' it", apostrophe), "do it, Doherty it");
  // A form without the mark still matches a heard word that carries marks after it.
  assert.equal(applyCustomWords("say c-.", words(["Cee", ["c"]])), "say Cee-.");
  // Shared-form warnings compare full spellings too: "c-" and "c" are different forms.
  assert.deepEqual(customWordWarnings({ word: "C-level", heardAs: ["c-"] }, { roster: [], others: words(["Cee", ["c"]]) }), []);
});

test("the macOS listener guards and reads the same focus verbs as the shared grammar", () => {
  // The native listener cannot import TypeScript, so its constants are pinned to the shared list here:
  // a verb added to src/shared/voice-focus-verbs.ts fails this test until Recognizer.swift has it too.
  const swift = readFileSync("native/voice-listener/Sources/VoiceListener/Recognizer.swift", "utf8");
  const literal = (pattern: RegExp) => {
    const match = pattern.exec(swift);
    assert.ok(match, String(pattern));
    return [...match[1]!.matchAll(/"([^"]*)"/gu)].map(([, word]) => word!).sort();
  };
  const focus = literal(/static let focusVerb = ("[^"]*")/u);
  const switches = literal(/static let switchVerbs: Set<String> = \[([^\]]*)\]/u);
  assert.deepEqual([...focus, ...switches].sort(), [...VOICE_FOCUS_VERB_WORDS].sort());
  assert.deepEqual(literal(/static let toForms: Set<String> = \[([^\]]*)\]/u), [...VOICE_FOCUS_TO_FORMS].sort());
  assert.match(swift, /static let guardWords: Set<String> = Set\(\["cancel", focusVerb\]\)\.union\(switchVerbs\)/u);
  assert.deepEqual([...VOICE_CUSTOM_WORD_GUARDS].sort(), ["cancel", ...VOICE_FOCUS_VERB_WORDS].sort());
});

test("a longer form wins over a shorter one, and earlier words win ties", () => {
  const list = words(["Visual Studio", ["visual studio"]], ["VS Code", ["visual studio code"]], ["Other", ["visual studio"]]);
  assert.equal(applyCustomWords("open Visual studio code please", list), "open VS Code please");
  assert.equal(applyCustomWords("open Visual studio please", list), "open Visual Studio please");
  // Replaced text is never read again: no chains.
  const chain = words(["beta", ["alpha"]], ["gamma", ["beta"]]);
  assert.equal(applyCustomWords("alpha beta", chain), "beta gamma");
});

test("custom words protect Cancel, the focus verbs, and whole Inbox commands", () => {
  for (const verb of VOICE_FOCUS_VERB_WORDS) assert.ok(VOICE_CUSTOM_WORD_GUARDS.includes(verb), verb);
  assert.ok(VOICE_CUSTOM_WORD_GUARDS.includes("cancel"));
  // A stored list that holds them anyway (an older build, a hand edit) still never rewrites them.
  const stored = words(["Kansas", ["cancel"]], ["Fokus", ["focus"]], ["Swapp", ["swap to"]], ["cancel", ["cancer"]],
    ["Switch", ["switch it"]], ["Index", ["inbox"]], ["Um Inbox", ["index"]]);
  assert.equal(applyCustomWords("cancel", stored), "cancel");
  assert.equal(applyCustomWords("focus Steve", stored), "focus Steve");
  assert.equal(applyCustomWords("swap to Steve", stored), "swap to Steve");
  assert.equal(applyCustomWords("cancer", stored), "cancer");
  assert.equal(applyCustomWords("switch it", stored), "switch it");
  assert.equal(applyCustomWords("Um, inbox", stored), "Um, inbox");
  assert.equal(applyCustomWords("index", stored), "index");
  assert.match(customWordSpellingProblem("cancel", "form") ?? "", /voice command/);
  assert.match(customWordSpellingProblem("please focus", "form") ?? "", /“focus” is a voice command/);
  assert.match(customWordSpellingProblem("Cancel", "word") ?? "", /never write it/);
  // A word that only contains one, such as a product name, may be written.
  assert.equal(customWordSpellingProblem("Nintendo Switch", "word"), null);
  assert.equal(VoiceConfigPatchSchema.safeParse({ customWords: words(["Kansas", ["cancel"]]) }).success, false);
});

test("saved Inbox forms correct ordinary addresses and preserve the standalone command", () => {
  const list = words(["Atlas", ["Inbox"]], ["Inbox Monitor", ["Inbox Moniter"]]);
  assert.deepEqual(StoredVoiceCustomWordsSchema.parse(list), list);
  assert.equal(applyCustomWords("Inbox, check the build", list), "Atlas, check the build");
  assert.equal(applyCustomWords("Inbox Moniter, check the build", list), "Inbox Monitor, check the build");
  assert.equal(applyCustomWords("Um, Inbox.", list), "Um, Inbox.");
  assert.equal(applyCustomWords("Index", words(["Inbox", ["Index"]])), "Index");
  assert.equal(applyCustomWords("Check the Index", words(["Inbox", ["Index"]])), "Check the Inbox");
});

test("a prefix-only custom word cannot create or erase the Inbox command", () => {
  const toNoise = words(["Bzz", ["buzz"]]);
  const fromNoise = words(["Buzz", ["bzz"]]);
  assert.equal(VoiceCustomWordListSchema.safeParse(toNoise).success, true);
  assert.equal(applyCustomWords("Buzz inbox", toNoise), "Buzz inbox");
  assert.equal(applyCustomWords("Bzz inbox", fromNoise), "Bzz inbox");
  assert.equal(applyCustomWords("Buzz inbox is noisy", toNoise), "Bzz inbox is noisy");

  const transcript = { text: "Buzz inbox", words: [{ text: "Buzz", startMs: 0, endMs: 100 }, { text: "inbox", startMs: 110, endMs: 400 }] };
  assert.equal(applyCustomWordsToTranscript(transcript, toNoise), transcript);
});

test("multi-word forms and words keep the word timings aligned with the text", () => {
  const timed = [
    { text: "restart", startMs: 0, endMs: 100 }, { text: "My", startMs: 100, endMs: 200 },
    { text: "sequel,", startMs: 200, endMs: 400 }, { text: "now", startMs: 400, endMs: 500 },
  ];
  assert.deepEqual(applyCustomWordsToTimings(timed, LIST), [
    { text: "restart", startMs: 0, endMs: 100 }, { text: "MySQL,", startMs: 100, endMs: 400 }, { text: "now", startMs: 400, endMs: 500 },
  ]);
  const split = applyCustomWordsToTimings([{ text: "Vscode", startMs: 0, endMs: 300 }], words(["VS Code", ["vscode"]]));
  assert.deepEqual(split, [{ text: "VS", startMs: 0, endMs: 150 }, { text: "Code", startMs: 150, endMs: 300 }]);
  const utterance = { id: "x", text: "restart My sequel, now", words: timed, capturedAt: 1, backend: "fluidaudio" as const };
  const corrected = applyCustomWordsToTranscript(utterance, LIST);
  assert.equal(corrected.text, "restart MySQL, now");
  assert.deepEqual(corrected.words.map(word => word.text), corrected.text.split(" "));
  assert.equal(corrected.id, "x");
  // Nothing to replace returns the same object.
  const plain = { ...utterance, text: "nothing here" };
  assert.equal(applyCustomWordsToTranscript(plain, LIST), plain);
});

test("the list is a voice setting: at most 100 words of 1 to 40 characters, five forms each, Normal by default", () => {
  assert.deepEqual(VOICE_CONFIG_DEFAULTS.customWords, [{ word: "Sidekick", heardAs: ["Side Kick"], boost: "strong" }]);
  assert.deepEqual(DEFAULT_VOICE_CUSTOM_WORDS, [{ word: "Sidekick", heardAs: ["Side Kick"], boost: "strong" }]);
  assert.notEqual(defaultVoiceCustomWords(), defaultVoiceCustomWords());
  assert.deepEqual(VoiceConfigSchema.parse({}).customWords, [{ word: "Sidekick", heardAs: ["Side Kick"], boost: "strong" }]);
  assert.deepEqual(VoiceConfigSchema.parse({ customWords: [] }).customWords, []);
  assert.equal(applyCustomWords("Side kick, check the build", VOICE_CONFIG_DEFAULTS.customWords), "Sidekick, check the build");
  assert.equal(applyCustomWords("ask side kick now", VOICE_CONFIG_DEFAULTS.customWords), "ask Sidekick now");
  assert.equal(applyCustomWords("side kicks stay", VOICE_CONFIG_DEFAULTS.customWords), "side kicks stay");
  const patch = VoiceConfigPatchSchema.parse({ customWords: [{ word: "  MySQL ", heardAs: [" my  sequel", "My Sequel"] }] });
  assert.deepEqual(patch.customWords, [{ word: "MySQL", heardAs: ["my sequel"], boost: "normal" }]);
  assert.deepEqual(applyVoiceConfigPatch(VOICE_CONFIG_DEFAULTS, patch).customWords, patch.customWords);
  assert.deepEqual(applyVoiceConfigPatch(VOICE_CONFIG_DEFAULTS, { customWords: [] }).customWords, []);
  const many = Array.from({ length: VOICE_CUSTOM_WORDS_MAX + 1 }, (_, index) => ({ word: `word${index}`, heardAs: [] }));
  assert.equal(VoiceCustomWordListSchema.safeParse(many.slice(0, VOICE_CUSTOM_WORDS_MAX)).success, true);
  assert.equal(VoiceCustomWordListSchema.safeParse(many).success, false);
  assert.equal(VoiceCustomWordListSchema.safeParse([{ word: "x".repeat(40) }]).success, true);
  assert.equal(VoiceCustomWordListSchema.safeParse([{ word: "x".repeat(41) }]).success, false);
  assert.equal(VoiceCustomWordListSchema.safeParse([{ word: "" }]).success, false);
  assert.equal(VoiceCustomWordListSchema.safeParse([{ word: "a", heardAs: ["b", "c", "d", "e", "f", "g"] }]).success, false);
  assert.equal(VoiceCustomWordListSchema.safeParse([{ word: "a", boost: "loud" }]).success, false);
  assert.equal(VoiceCustomWordListSchema.safeParse([{ word: "MySQL" }, { word: "mysql" }]).success, false);
  for (const ok of ["C++", "C#", "Node.js", "O'Brien", "AT&T", "Jean-Luc"]) assert.equal(customWordSpellingProblem(ok), null, ok);
  for (const bad of ["a:b", "a,b", "-lead", "under_score", "emoji 🎉"]) assert.notEqual(customWordSpellingProblem(bad), null, bad);
  // Stored values are read tolerantly: one bad entry is dropped, the rest are kept.
  const stored = StoredVoiceCustomWordsSchema.parse([{ word: "MySQL", heardAs: ["my sequel"] }, { word: "bad:word" }, "junk", { word: "mysql" }]);
  assert.deepEqual(stored, [{ word: "MySQL", heardAs: ["my sequel"], boost: "normal" }]);
  assert.deepEqual(VoiceConfigSchema.parse({ customWords: "nonsense" }).customWords, []);
});

test("warnings name roster forms, roster words, the separator, everyday words and shared forms", () => {
  const roster = [{ name: "Steve" }, { name: "Deep Focus" }];
  const text = (entry: Pick<VoiceCustomWord, "word" | "heardAs">, others: VoiceCustomWord[] = []) =>
    customWordWarnings(entry, { roster, separator: "bagel", others }).map(customWordWarningText);
  assert.deepEqual(text({ word: "Stephen", heardAs: ["steve"] }),
    ["“steve” is how you address Steve. Replacing it can stop messages reaching that agent."]);
  assert.deepEqual(text({ word: "steve", heardAs: [] }), ["“Steve” is already a name voice listens for in Who you can address."]);
  assert.deepEqual(text({ word: "Bagel Labs", heardAs: ["bagel"] }),
    ["“bagel” is your separator word. Replacing it stops it splitting messages."]);
  assert.deepEqual(text({ word: "Will", heardAs: ["will"] }), ["“will” is an everyday word. Every time voice hears it, it is replaced."]);
  assert.deepEqual(text({ word: "Postgres", heardAs: ["post grass"] }, words(["PostGIS", ["post grass"]])),
    ["“post grass” is also a heard-as form of PostGIS. The word higher in the list wins."]);
  assert.deepEqual(text({ word: "MySQL", heardAs: ["my sequel"] }), []);
});

test("import and export use one word per line, as Word: heard as, heard as", () => {
  const exported = formatCustomWords(words(["MySQL", ["my sequel", "my sql"]], ["Kubernetes", []]));
  assert.equal(exported, "MySQL: my sequel, my sql\nKubernetes");
  const current = words(["MySQL", ["my sequel"], "strong"]);
  const result = importCustomWords("# my words\nmysql: my sequel, my ess queue ell\n\nKubernetes: cube a net ease\nPostgres", current);
  assert.deepEqual(result.problems, []);
  assert.equal(result.added, 2);
  assert.equal(result.updated, 1);
  assert.deepEqual(result.list, [
    { word: "mysql", heardAs: ["my sequel", "my ess queue ell"], boost: "strong" },
    { word: "Kubernetes", heardAs: ["cube a net ease"], boost: "normal" },
    { word: "Postgres", heardAs: [], boost: "normal" },
  ]);
  assert.deepEqual(importCustomWords(formatCustomWords(result.list), []).list, result.list.map(entry => ({ ...entry, boost: "normal" })));
  // A word spaced differently from its saved spelling updates it, keeping its boost.
  const spaced = importCustomWords("VS  Code: code editor", words(["VS Code", ["vs code"], "strong"]));
  assert.deepEqual(spaced.problems, []);
  assert.equal(spaced.updated, 1);
  assert.deepEqual(spaced.list, [{ word: "VS Code", heardAs: ["code editor"], boost: "strong" }]);
  assert.equal(VoiceCustomWordListSchema.safeParse(spaced.list).success, true);
  const refused = importCustomWords("Good: fine\nBad word!: x\nKansas: cancel\nToo: a, b, c, d, e, f", []);
  assert.deepEqual(refused.problems, [
    "Line 2: Use letters, numbers, single spaces, and ' . + # & - only. Start with a letter or number.",
    "Line 3: “cancel” is a voice command, so custom words never replace it.",
    "Line 4: Use at most 5 heard-as forms.",
  ]);
  const full = importCustomWords(Array.from({ length: VOICE_CUSTOM_WORDS_MAX + 1 }, (_, index) => `w${index}`).join("\n"), []);
  assert.deepEqual(full.problems, [`The import makes ${VOICE_CUSTOM_WORDS_MAX + 1} words. Keep at most ${VOICE_CUSTOM_WORDS_MAX}.`]);
});

test("a heard-as form that is the required wake word is warned about, unless the word is the wake word itself", () => {
  const text = (entry: Pick<VoiceCustomWord, "word" | "heardAs">, wakeWord?: string) =>
    customWordWarnings(entry, { roster: [], separator: "bagel", wakeWord }).map(customWordWarningText);
  const entry = { word: "Hudson", heardAs: ["hugh sten", "houston"] };
  assert.deepEqual(text(entry, "Houston"),
    ["“houston” is your wake word. Voice writes “Hudson” before it looks for the wake word, so saying it no longer wakes voice."]);
  assert.deepEqual(text(entry), [], "nothing while no word is required");
  assert.deepEqual(text({ word: "Houston", heardAs: ["hugh sten"] }, "Houston"), [], "teaching voice the wake word is fine");
  assert.deepEqual(text({ word: "houston", heardAs: ["Houston"] }, "Houston"), []);
  const replaced = (word: string) => `“houston” is your wake word. Voice writes “${word}” before it looks for the wake word`;
  for (const word of ["Houston Echo", "Mission Control Houston"]) {
    assert.deepEqual(text({ word, heardAs: ["houston"] }, "Houston"), [`${replaced(word)}.`], "still wakes voice");
  }
  for (const word of ["Our Mission Control Houston", "Houston's Echo"]) {
    assert.deepEqual(text({ word, heardAs: ["houston"] }, "Houston"), [`${replaced(word)}, so saying it no longer wakes voice.`]);
  }
});
