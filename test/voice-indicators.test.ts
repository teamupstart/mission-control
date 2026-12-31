import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { VOICE_HOLD_BLOCK_TEXT, VOICE_HOLD_BLOCKS, VOICE_INDICATOR_IDS, voiceStateOff } from "../src/shared/voice.ts";
import { VoiceIndicatorButton, voiceIndicatorMode } from "../src/web/components/VoiceIndicators.tsx";
import { HeardRow } from "../src/web/components/RecentlyHeard.tsx";

test("indicators withhold speech hints until the listener has microphone access without losing mute or hold feedback", () => {
  const base = voiceStateOff();
  for (const mode of ["listening", "waiting-for-key", "push-to-talk"] as const) {
    for (const listenerMicrophone of ["not-determined", "restricted", "unknown", "denied"] as const) {
      assert.equal(voiceIndicatorMode({ ...base, mode, listenerMicrophone }), "unavailable");
    }
    assert.equal(voiceIndicatorMode({ ...base, mode, listenerMicrophone: "granted" }), mode);
    assert.equal(voiceIndicatorMode({ ...base, mode }), mode, "older daemons omit listener permission");
  }
  const pending = { ...base, listenerMicrophone: "not-determined" as const };
  assert.equal(voiceIndicatorMode({ ...pending, mode: "muted" }), "muted");
  assert.equal(voiceIndicatorMode({ ...pending, mode: "push-to-talk", pushToTalkBlocked: "listener" }), "push-to-talk");
  assert.equal(voiceIndicatorMode({ ...pending, mode: "push-to-talk", pushToTalkBlocked: "microphone" }), "push-to-talk");
});

for (const id of VOICE_INDICATOR_IDS) {
  test(id + " renders a glyph, mode and correct action in each state", () => {
    for (const [mode, word, action] of [
      ["listening", "Listening", "Mute"], ["muted", "Muted", "Unmute"],
      ["auto-muted", "On a call", "Mute"], ["push-to-talk", "Talk", "Mute"],
      ["unavailable", "Not listening", "Open Setup"],
    ] as const) {
      for (const chord of [undefined, "ctrl+alt+m"]) {
        const html = renderToStaticMarkup(createElement(VoiceIndicatorButton, { id, mode, chord, onClick() {} }));
        assert.ok(html.includes(`aria-label="Voice: ${word.toLowerCase()}. ${action}"`));
        assert.ok(html.includes("<svg"));
        assert.ok(html.includes(`>${word}<`));
        assert.equal(html.includes("⌃⌥M"), !!chord);
        if (chord && (id === "status-line" || id === "floating")) {
          assert.ok(html.includes(`Click to ${action.toLowerCase()}`));
          assert.match(html, /Hold <kbd[^>]*>⌃⌥M<\/kbd> to talk/);
        }
      }
    }
  });
}

// "Listening while held" comes from the desktop's key-down. A hold the daemon captures nothing for
// must say so instead, with the reason, on every indicator style.
for (const id of VOICE_INDICATOR_IDS) {
  test(id + " says Not listening, with the reason, for a hold with no capture", () => {
    const held = renderToStaticMarkup(createElement(VoiceIndicatorButton, { id, mode: "push-to-talk", showHoldHint: true }));
    assert.ok(held.includes(">Listening while held<"));
    assert.ok(!held.includes("vi-hold-blocked"));
    for (const blocked of VOICE_HOLD_BLOCKS) {
      const html = renderToStaticMarkup(createElement(VoiceIndicatorButton, { id, mode: "push-to-talk", showHoldHint: true, blocked }));
      assert.ok(html.includes(">Not listening<"), `${id} ${blocked}`);
      assert.ok(!html.includes("Listening while held"), `${id} ${blocked}`);
      assert.ok(html.includes("vi-hold-blocked"));
      if (id === "status-line" || id === "floating") assert.ok(html.includes(VOICE_HOLD_BLOCK_TEXT[blocked].now));
      else assert.ok(html.includes(`aria-label="Voice: Not listening. ${VOICE_HOLD_BLOCK_TEXT[blocked].now}"`));
    }
    // A block only matters while the key is down.
    const idle = renderToStaticMarkup(createElement(VoiceIndicatorButton, { id, mode: "waiting-for-key", showHoldHint: true, blocked: "grant" }));
    assert.ok(!idle.includes("Not listening"));
  });
}

test("diagnostics mark the heard spelling of a rejected name and its closest candidate", () => {
  const html = renderToStaticMarkup(createElement(HeardRow, { roster: [], now: 12000, entry: {
    id: "test", time: 0, text: "Stevie, check the build", matchedName: "Steve",
    outcome: "ignored", rule: "near-miss", pauseMs: null, detail: "",
  } }));
  for (const fragment of ['class="is-miss">Stevie</mark>', "Steve</strong>", "near miss rejected", "Not routed", "12s"]) {
    assert.ok(html.includes(fragment));
  }
});

test("a spoken selection names the selected agent without marking the selection as an address", () => {
  const html = renderToStaticMarkup(createElement(HeardRow, { roster: [], now: 0, entry: {
    id: "pick", time: 0, text: "second", matchedName: "Will", outcome: "control", rule: "pick", pauseMs: null, detail: "",
  } }));
  assert.match(html, /<td>second<\/td>/);
  assert.match(html, /<strong>Will<\/strong>/);
  assert.match(html, /spoken selection/);
});

for (const id of VOICE_INDICATOR_IDS) {
  test(id + " waits for the configured wake word, then lights up when it is heard", () => {
    const draw = (wakeWord?: { word: string; heard: boolean }, mode: "listening" | "muted" = "listening") =>
      renderToStaticMarkup(createElement(VoiceIndicatorButton, { id, mode, onClick() {}, ...(wakeWord && { wakeWord }) }));
    for (const word of ["Houston", "Jupiter"]) {
      const waiting = draw({ word, heard: false });
      assert.ok(waiting.includes(`>Waiting for &quot;${word}&quot;<`));
      assert.ok(waiting.includes(`aria-label="Voice: waiting for &quot;${word}&quot;. Mute"`));
      assert.ok(waiting.includes(`Say &quot;${word}&quot;, a name, then your message. Click to mute.`));
      assert.match(waiting, /vi-wake-waiting/u);
      const heard = draw({ word, heard: true });
      assert.ok(heard.includes(">Listening<"));
      assert.ok(heard.includes('aria-label="Voice: listening. Mute"'));
      assert.match(heard, /vi-wake-heard/u);
      assert.doesNotMatch(heard, new RegExp(`${word}|a name, then|vi-hint`, "u"), "no hint once the word is heard");
      assert.doesNotMatch(waiting + heard, /aria-live|role="status"/u, "a change is not announced");
    }
    assert.equal(draw({ word: "Houston", heard: true }, "muted"), draw(undefined, "muted"), "only listening waits for the word");
    assert.doesNotMatch(draw(), /vi-wake/u);
  });
}
