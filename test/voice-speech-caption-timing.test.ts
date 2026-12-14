import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { pcmCaptionStarts } from "../src/server/voice/speech-caption-timing.ts";
import { captionTiming } from "../src/shared/voice-speech.ts";

const recording = readFileSync(new URL("./fixtures/voice/steve-check-the-build.wav", import.meta.url));

test("the original cutoff includes reached fallback words even as the listener prefix grows", () => {
  const pcm = pcmCaptionStarts(recording, 4);
  for (const matched of [[], [200], [200, 1043.5625, 1330.4375, 1565.25]]) {
    const timing = captionTiming(matched, pcm);
    assert.equal(timing.countAt(1043.5), 1);
    assert.equal(timing.countAt(1043.5625), 2);
    assert.equal(timing.countAt(1110), 2);
  }
  const corrected = captionTiming([200, 1200], pcm);
  assert.equal(corrected.countAt(1110), 1, "a confirmed later onset supersedes a fallback cue");
  assert.deepEqual(captionTiming([200, 1400], pcm).times, [200, 1400, 1580], "no reused burst");
});

test("PCM captions follow the recorded pause and the subsequent connected words", () => {
  const starts = pcmCaptionStarts(recording, 4);
  assert.equal(starts.length, 4);
  assert.deepEqual(starts.slice(0, 2), [200, 1043.5625]);
  assert.ok(starts[2]! >= 1330 && starts[2]! < 1500);
  assert.ok(starts[3]! >= 1565 && starts[3]! < 1750);
  // Lengthen only the silence between Steve and check. Every later
  // cue must move with the audio even though the word count is unchanged.
  const cut = 44 + 800 * 32;
  const delayed = Buffer.concat([recording.subarray(0, cut), Buffer.alloc(250 * 32), recording.subarray(cut)]);
  delayed.writeUInt32LE(delayed.length - 8, 4);
  delayed.writeUInt32LE(delayed.length - 44, 40);
  assert.deepEqual(pcmCaptionStarts(delayed, 4), [200, ...starts.slice(1).map(ms => ms + 250)]);
});

test("PCM captions do not schedule words from silence, a sustained sound or trailing data", () => {
  const audio = Buffer.from(recording);
  audio.fill(0, 44);
  assert.deepEqual(pcmCaptionStarts(audio, 4), []);
  audio.fill(16, 44 + 100 * 32, 44 + 900 * 32);
  assert.deepEqual(pcmCaptionStarts(audio, 4), [100]);
  assert.deepEqual(pcmCaptionStarts(Buffer.concat([audio, recording]), 4), [100]);
  assert.deepEqual(pcmCaptionStarts(audio.subarray(0, 30), 4), []);
});
