import assert from "node:assert/strict";
import test from "node:test";
import { LISTENER_LOG_LINES_PER_WINDOW, LISTENER_LOG_WINDOW_MS, stderrForwarder } from "../src/main/voice-listener.ts";

test("every listener stderr line reaches daemon.log with a voice-listener prefix, rate limited per window", () => {
  const logged: string[] = [];
  let now = 1_000;
  const forward = stderrForwarder(line => logged.push(line), 42, () => now);
  forward("Voice listener dictation event=hold-cancelled reason=speech-to-play revision=g:1 holdMs=3667 phrases=1 released=false");
  forward("Voice daemon declined an utterance.");
  assert.deepEqual(logged, [
    "voice-listener pid=42: Voice listener dictation event=hold-cancelled reason=speech-to-play revision=g:1 holdMs=3667 phrases=1 released=false",
    "voice-listener pid=42: Voice daemon declined an utterance.",
  ]);

  for (let index = 0; index < LISTENER_LOG_LINES_PER_WINDOW + 5; index++) forward("line " + index);
  assert.equal(logged.length, LISTENER_LOG_LINES_PER_WINDOW, "the window's budget is spent");

  now += LISTENER_LOG_WINDOW_MS;
  forward("after the window");
  assert.deepEqual(logged.slice(-2), [
    "voice-listener pid=42: 7 line(s) suppressed by the rate limit",
    "voice-listener pid=42: after the window",
  ]);
});
