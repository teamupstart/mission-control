import assert from "node:assert/strict";
import test from "node:test";
import { heldTray, voiceTray } from "../src/main/voice-tray.ts";
import { ShellVoiceStateSchema } from "../src/main/voice-state-schema.ts";

test("selected tray glyphs and native menu actions cover every mode", () => {
  assert.equal(voiceTray("off", false), null);
  for (const [mode, image, status] of [
    ["listening", "mic", "listening for names"],
    ["muted", "mic-off", "muted"],
    ["auto-muted", "phone", "muted for a call"],
    ["push-to-talk", "ptt", "push-to-talk active"],
    ["unavailable", "mic-off", "not listening"],
    ["reconnecting", "mic-off", "reconnecting"],
  ] as const) {
    const muted = mode === "muted";
    assert.deepEqual(voiceTray(mode, muted), {
      image: `voice-${image}Template.png`, status: `Voice: ${status}`,
      action: muted ? "Unmute Voice" : "Mute Voice", nextMuted: !muted,
    });
  }
  assert.equal(voiceTray("unavailable", true)?.action, "Unmute Voice");
  assert.equal(voiceTray("reconnecting", true)?.action, "Unmute Voice");
});

test("held spoken replies read as held during the call and to play after it, and are absent with none waiting", () => {
  assert.equal(heldTray(undefined), null);
  assert.equal(heldTray({ active: true, unread: 0 }), null, "a call with nothing held changes nothing");
  assert.equal(heldTray({ active: false, unread: 0 }), null);
  assert.deepEqual(heldTray({ active: true, unread: 4 }),
    { title: "4 held", menu: "Held Replies: 4 held", tooltip: "4 spoken replies held during the call" });
  assert.deepEqual(heldTray({ active: false, unread: 1 }),
    { title: "1 to play", menu: "Held Replies: 1 to play", tooltip: "1 held spoken reply to play" });
});

test("the tray names the wake word while listening needs it, and only then", () => {
  assert.equal(voiceTray("listening", false, undefined, "Houston")?.status, "Voice: waiting for “Houston”");
  assert.equal(voiceTray("listening", false, undefined, "Jupiter")?.status, "Voice: waiting for “Jupiter”");
  assert.deepEqual(voiceTray("muted", true, undefined, "Houston"), voiceTray("muted", true));
  const state = { mode: "listening", model: { status: "missing", backend: null, directory: null } };
  assert.equal(ShellVoiceStateSchema.parse(state).wakeWord, undefined, "a daemon without the field still parses");
  assert.deepEqual(ShellVoiceStateSchema.parse({ ...state, wakeWord: { word: "Houston", heard: true } }).wakeWord, { word: "Houston", heard: true });
});
