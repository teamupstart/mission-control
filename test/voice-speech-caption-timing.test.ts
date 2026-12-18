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

test("without alignment, connected speech is paced proportionally within the declared audio", () => {
  const audio = Buffer.from(recording);
  audio.fill(0, 44);
  assert.deepEqual(pcmCaptionStarts(audio, 4), []);
  audio.fill(16, 44 + 100 * 32, 44 + 900 * 32);
  assert.deepEqual(pcmCaptionStarts(audio, 4), [100, 300, 500, 700]);
  assert.deepEqual(pcmCaptionStarts(Buffer.concat([audio, recording]), 4), [100, 300, 500, 700]);
  audio.fill(0, 44 + 500 * 32);
  assert.deepEqual(pcmCaptionStarts(audio, 4), [100, 200, 300, 400], "a WAV shortened to 2x needs no rate adjustment");
  assert.deepEqual(pcmCaptionStarts(audio.subarray(0, 30), 4), []);
});

test("proportional timing progresses when every audible span is shorter than three frames", () => {
  const audio = Buffer.from(recording).fill(0, 44);
  audio.fill(16, 44 + 100 * 32, 44 + 110 * 32);
  audio.fill(16, 44 + 900 * 32, 44 + 920 * 32);
  const starts = pcmCaptionStarts(audio, 3);
  assert.deepEqual(starts, [100, 900, 910]);
  assert.equal(captionTiming([], starts).countAt(899), 1);
});

test("three separated short spans yield exactly two starts for two words", () => {
  const audio = Buffer.from(recording).fill(0, 44);
  for (const start of [200, 700, 1200]) audio.fill(16, 44 + start * 32, 44 + (start + 20) * 32);
  assert.deepEqual(pcmCaptionStarts(audio, 2), [200, 700]);
});

test("pause grouping separates breaks exactly 100 ms apart at sample precision", () => {
  // At 16 kHz the first gap is 110 ms, and the second is 210 ms +/- one sample.
  for (const delta of [-1, 0, 1]) {
    const audio = Buffer.from(recording).fill(0, 44);
    const last = 600 * 16 + delta;
    for (const sample of [200 * 16, 350 * 16, last]) {
      audio.fill(16, 44 + sample * 2, 44 + (sample + 40 * 16) * 2);
    }
    assert.deepEqual(pcmCaptionStarts(audio, 2), [200, delta < 0 ? 350 : last / 16]);
  }
});

for (const [second, cutoff] of [[540, 500], [495, 450]] as const) {
  test(`an internal pause in the opening word keeps the ${second} ms word hidden at ${cutoff} ms`, () => {
    const audio = Buffer.from(recording).fill(0, 44);
    // The 110 ms internal pause can be shorter or longer than the true word break.
    for (const start of [200, 350, second, 1200]) audio.fill(16, 44 + start * 32, 44 + (start + 40) * 32);
    const starts = pcmCaptionStarts(audio, 3);
    assert.deepEqual(starts, [200, second, 1200]);
    const { countAt } = captionTiming([], starts);
    assert.deepEqual([350, cutoff, second - 1, second, 1199, 1200].map(countAt), [1, 1, 1, 2, 2, 3]);
  });
}

for (const [second, gap] of [[700, 110], [325, 110], [415, 200]] as const) {
  test(`surplus spans in the final word preserve the ${second} ms word through interruption`, () => {
    const audio = Buffer.from(recording).fill(0, 44);
    // The 105 and 195 ms word breaks are each 5 ms shorter than the internal pauses.
    for (const start of [200, second]) audio.fill(16, 44 + start * 32, 44 + (start + 20) * 32);
    for (let i = 0; i < 3; i++) {
      const start = 1200 + i * (40 + gap);
      audio.fill(16, 44 + start * 32, 44 + (start + 40) * 32);
    }
    const starts = pcmCaptionStarts(audio, 3);
    assert.deepEqual(starts, [200, second, 1200]);
    assert.deepEqual([second - 1, second, 1199, 1200].map(captionTiming([], starts).countAt), [1, 2, 2, 3]);
  });
}

test("surplus spans in the opening word do not reveal later words before the pauses", () => {
  const audio = Buffer.from(recording).fill(0, 44);
  for (const start of [200, 350, 500, 1000, 1500]) audio.fill(16, 44 + start * 32, 44 + (start + 40) * 32);
  const starts = pcmCaptionStarts(audio, 3);
  assert.deepEqual(starts, [200, 1000, 1500]);
  assert.equal(captionTiming([], starts).countAt(999), 1);
});

test("mixed short and sustained spans reveal the opening words and preserve them at interruption", () => {
  const audio = Buffer.from(recording).fill(0, 44);
  for (const [start, end] of [[200, 220], [700, 720], [1200, 1240]] as const) {
    audio.fill(16, 44 + start * 32, 44 + end * 32);
  }
  const starts = pcmCaptionStarts(audio, 3);
  assert.deepEqual(starts, [200, 700, 1200]);
  const { countAt } = captionTiming([], starts);
  assert.deepEqual([199, 200, 699, 700, 1199, 1200].map(countAt), [0, 1, 1, 2, 2, 3]);
  audio.fill(16, 44 + 1240 * 32, 44 + 1500 * 32);
  assert.deepEqual(pcmCaptionStarts(audio, 4), [200, 700, 1200, 1350]);

  // Two 20 ms dips split the last word into three bursts within a single span.
  audio.fill(0, 44 + 1240 * 32, 44 + 1260 * 32);
  audio.fill(0, 44 + 1300 * 32, 44 + 1320 * 32);
  audio.fill(0, 44 + 1360 * 32);
  const clustered = pcmCaptionStarts(audio, 3);
  assert.deepEqual(clustered, [200, 700, 1200]);
  assert.equal(captionTiming([], clustered).countAt(1199), 2);
  assert.deepEqual(pcmCaptionStarts(audio, 4), [200, 700, 1200, 1340], "only surplus words use later bursts");
  assert.deepEqual(pcmCaptionStarts(audio, 5), [200, 700, 1200, 1280, 1340], "both burst midpoints exactly fill the remaining slots");
});

test("late bursts leave the opening phrase visible through interruption", () => {
  const audio = Buffer.from(recording).fill(0, 44);
  audio.fill(16, 44 + 200 * 32, 44 + 800 * 32);
  for (const start of [1200, 1260, 1320]) audio.fill(16, 44 + start * 32, 44 + (start + 40) * 32);
  const starts = pcmCaptionStarts(audio, 4);
  assert.deepEqual(starts, [200, 400, 600, 1200]);
  const { countAt } = captionTiming([], starts);
  assert.deepEqual([199, 200, 399, 400, 599, 600, 1000, 1199, 1200].map(countAt), [0, 1, 1, 2, 2, 3, 3, 3, 4]);
});

test("quiet bursts use the local volume threshold even when later speech is louder", () => {
  const audio = Buffer.from(recording).fill(0, 44);
  audio.fill(1, 44 + 200 * 32, 44 + 560 * 32);
  for (const start of [1200, 1300, 1400]) audio.fill(16, 44 + start * 32, 44 + (start + 80) * 32);
  // Three words need proportional spacing. The last two have a usable burst midpoint.
  assert.deepEqual(pcmCaptionStarts(audio, 5), [200, 320, 440, 1200, 1440]);

  // Two brief dips create distinct bursts within the quiet span. A WAV-wide
  // peak would miss them and leave the proportional cues at 320 and 440 ms.
  audio.fill(0, 44 + 280 * 32, 44 + 300 * 32);
  audio.fill(0, 44 + 400 * 32, 44 + 420 * 32);
  assert.deepEqual(pcmCaptionStarts(audio, 5), [200, 350, 490, 1200, 1440]);
});

test("a second burst within one span needs three frames to supply a caption cue", () => {
  // A 20 ms gap keeps both bursts in one span. Below three frames the
  // second word uses the span midpoint. Otherwise it uses the burst midpoint.
  for (const [frames, cue] of [[2, 270], [3, 330], [4, 340]] as const) {
    const audio = Buffer.from(recording).fill(0, 44);
    audio.fill(16, 44 + 200 * 32, 44 + 300 * 32);
    audio.fill(16, 44 + 320 * 32, 44 + (320 + frames * 10) * 32);
    assert.deepEqual(pcmCaptionStarts(audio, 2), [200, cue], `${frames}-frame second burst`);
  }
});

test("at three frames the fallback excludes an isolated impulse but retains short speech", () => {
  // At 16 kHz three frames are 480 samples. Vary the second span by one sample.
  for (const samples of [479, 480, 481]) {
    const audio = Buffer.from(recording).fill(0, 44);
    audio.writeInt16LE(4096, 44 + 100 * 32);
    audio.fill(16, 44 + 900 * 32, 44 + 900 * 32 + samples * 2);
    const expected = samples < 480 ? [100, 900, 900 + samples / 32] : [900, 900 + samples / 48, 900 + samples / 24];
    assert.deepEqual(pcmCaptionStarts(audio, 3), expected);
    audio.fill(16, 44 + 100 * 32, 44 + 120 * 32);
    assert.deepEqual(pcmCaptionStarts(audio, 3), [100, 900, 900 + samples / 32]);
  }
});

test("a one-word caption skips an isolated impulse that precedes sustained speech", () => {
  const audio = Buffer.from(recording).fill(0, 44);
  audio.writeInt16LE(4096, 44 + 100 * 32);
  assert.deepEqual(pcmCaptionStarts(audio, 1), [100], "a buffer holding only a click still reports it");
  audio.fill(16, 44 + 900 * 32, 44 + 900 * 32 + 481 * 2);
  assert.deepEqual(pcmCaptionStarts(audio, 1), [900]);
  audio.fill(16, 44 + 100 * 32, 44 + 120 * 32);
  assert.deepEqual(pcmCaptionStarts(audio, 1), [100], "short speech before the sustained word is kept");
});

test("proportional cues skip pauses and freeze at the same word on interruption", () => {
  const audio = Buffer.from(recording);
  audio.fill(0, 44);
  audio.fill(16, 44 + 100 * 32, 44 + 300 * 32);
  audio.fill(16, 44 + 900 * 32, 44 + 1500 * 32);
  const starts = pcmCaptionStarts(audio, 4);
  assert.deepEqual(starts, [100, 900, 1100, 1300]);
  assert.equal(captionTiming([], starts).countAt(899), 1);
  assert.equal(captionTiming([], starts).countAt(1100), 3);
  assert.deepEqual(captionTiming([110, 950], starts).times, [110, 950, 1100, 1300]);
});
