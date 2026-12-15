import assert from "node:assert/strict";
import test from "node:test";
import { focusBackgroundLine, focusConfirmationLine, VOICE_FOCUS_LINES } from "../src/shared/voice-focus-lines.ts";
import { VOICE_CONTROL_WORDS } from "../src/shared/voice-names.ts";
import { parseVoiceVerbCommand } from "../src/shared/voice-commands.ts";
import { focusLinePossible } from "../src/shared/voice-speech.ts";
import { VOICE_CONFIG_DEFAULTS, VoiceConfigSchema, type VoiceState } from "../src/shared/voice.ts";
import { FOCUS_CORPUS_ROSTER } from "./fixtures/voice-focus-corpus.ts";

const firstWord = (line: string) => line.split(/\s+/u)[0]!.replace(/[^\p{L}']/gu, "").toLowerCase();

test("ten confirmation lines, each naming the agent, none starting with a roster name, the verb or a control word", () => {
  assert.equal(VOICE_FOCUS_LINES.length, 10);
  const forbidden = new Set([...FOCUS_CORPUS_ROSTER.map(name => name.toLowerCase().split(" ")[0]!), "focus", ...VOICE_CONTROL_WORDS]);
  const roster = FOCUS_CORPUS_ROSTER.map(name => ({ name, key: name, kind: "session" as const, taskId: name, sessionId: name, role: "",
    colorId: null, agent: "claude" as const, state: "running" as const }));
  for (const line of [...VOICE_FOCUS_LINES.map(make => make("Steve")), focusBackgroundLine("Steve")]) {
    assert.ok(line.includes("Steve"), line);
    assert.ok(!forbidden.has(firstWord(line)), line);
    // An echo of the line is never itself a focus command.
    assert.equal(parseVoiceVerbCommand(line, roster)?.match.kind === "exact" ? line : null, null, line);
  }
  // Three to five words: about a second of speech.
  for (const make of VOICE_FOCUS_LINES) assert.ok(make("Steve").split(/\s+/u).length <= 5, make("Steve"));
  assert.equal(new Set(VOICE_FOCUS_LINES.map(make => make("Steve"))).size, 10, "ten different lines");
});

test("a line is chosen at random and never the one spoken last", () => {
  for (let previous = 0; previous < VOICE_FOCUS_LINES.length; previous++) {
    for (const random of [0, 0.5, 0.999999]) {
      assert.notEqual(focusConfirmationLine("Steve", previous, () => random).index, previous);
    }
  }
  const seen = new Set<number>();
  let previous: number | null = null;
  for (let i = 0; i < 200; i++) {
    const { index } = focusConfirmationLine("Steve", previous);
    assert.notEqual(index, previous);
    seen.add(index);
    previous = index;
  }
  assert.ok(seen.size > 5, "the lines vary");
});

test("the line plays with its setting, Speak replies aloud, a speaker, listening/muted/waiting-for-key, and no call", () => {
  const state = (mode: VoiceState["mode"], available = true) => ({ mode, capabilities: { "speech-output": { available } } }) as unknown as VoiceState;
  const on = VOICE_CONFIG_DEFAULTS;
  assert.equal(on.focusSpoken, true);
  assert.equal(focusLinePossible(on, state("listening"), false), true);
  assert.equal(focusLinePossible(on, state("muted"), false), true, "microphone mute does not silence focus confirmation");
  assert.equal(focusLinePossible(on, state("waiting-for-key"), false), true, "after a push-to-talk release");
  assert.equal(focusLinePossible({ ...on, focusSpoken: false }, state("listening"), false), false);
  assert.equal(focusLinePossible({ ...on, speech: { ...on.speech, playback: false } }, state("listening"), false), false);
  for (const mode of ["auto-muted", "push-to-talk", "off", "unavailable"] as const) assert.equal(focusLinePossible(on, state(mode), false), false, mode);
  assert.equal(focusLinePossible(on, state("listening", false), false), false);
  assert.equal(focusLinePossible(on, state("listening"), true), false, "a call");
});

test("a voice config stored before the focus settings reads their defaults", () => {
  const old = VoiceConfigSchema.parse({ listeningMode: "always-on", planFormsByVoice: false });
  assert.equal(old.focusBringsForward, false);
  assert.equal(old.focusSpoken, true);
});
