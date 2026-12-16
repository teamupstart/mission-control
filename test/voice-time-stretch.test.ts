import assert from "node:assert/strict";
import test from "node:test";
import { timeStretchSpeech } from "../src/voice-speaker/time-stretch.ts";

const RATE = 44_100;

/** Synthesize a voiced harmonic tone (fundamental + 2nd & 3rd harmonics) at `f0` Hz. */
function harmonicTone(f0: number, durationMs: number, rate = RATE, amplitude = 0.5): Float32Array {
  const n = Math.round((durationMs / 1000) * rate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    out[i] = amplitude * (0.6 * Math.sin(2 * Math.PI * f0 * t)
      + 0.25 * Math.sin(2 * Math.PI * 2 * f0 * t)
      + 0.15 * Math.sin(2 * Math.PI * 3 * f0 * t));
  }
  return out;
}

/** Estimate fundamental frequency via first strong normalized autocorrelation peak in [65, 350] Hz. */
function estimateF0(samples: Float32Array, rate = RATE): number {
  const start = Math.floor(samples.length * 0.2);
  const len = Math.min(4096, samples.length - start);
  const minLag = Math.floor(rate / 350);
  const maxLag = Math.min(Math.floor(rate / 65), Math.floor(len / 2));
  const scores = new Float64Array(maxLag + 1);
  let globalMax = -Infinity;
  let globalBest = minLag;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let dot = 0;
    let eA = 0;
    let eB = 0;
    for (let i = 0; i < len - lag; i++) {
      const a = samples[start + i]!;
      const b = samples[start + i + lag]!;
      dot += a * b;
      eA += a * a;
      eB += b * b;
    }
    const score = dot / Math.sqrt(eA * eB + 1e-12);
    scores[lag] = score;
    if (score > globalMax) {
      globalMax = score;
      globalBest = lag;
    }
  }
  // Pick the shortest-lag (highest-frequency) local peak within 95% of the global correlation
  // maximum so subharmonic multiples (2T, 3T) do not alias f0 to f0/2.
  const threshold = globalMax * 0.95;
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    const s = scores[lag]!;
    if (s >= threshold && s >= scores[lag - 1]! && s >= scores[lag + 1]!) return rate / lag;
  }
  return rate / globalBest;
}

/** Locate active bursts (regions with 10ms RMS > threshold) in milliseconds. */
function activeBursts(samples: Float32Array, rate = RATE, threshold = 0.05): Array<{ startMs: number; endMs: number }> {
  const frame = Math.round(rate / 100); // 10ms
  const bursts: Array<{ startMs: number; endMs: number }> = [];
  let inBurst = false;
  let start = 0;
  for (let i = 0; i < samples.length; i += frame) {
    const end = Math.min(samples.length, i + frame);
    let sum = 0;
    for (let j = i; j < end; j++) sum += samples[j]! * samples[j]!;
    const active = Math.sqrt(sum / (end - i)) > threshold;
    if (active && !inBurst) {
      inBurst = true;
      start = (i * 1000) / rate;
    } else if (!active && inBurst) {
      inBurst = false;
      bursts.push({ startMs: start, endMs: (i * 1000) / rate });
    }
  }
  if (inBurst) bursts.push({ startMs: start, endMs: (samples.length * 1000) / rate });
  return bursts;
}

test("speed 1 returns the original samples unchanged and rejects invalid arguments", () => {
  const input = harmonicTone(180, 200);
  assert.equal(timeStretchSpeech(input, RATE, 1), input);
  assert.equal(timeStretchSpeech(new Float32Array(0), RATE, 1.5).length, 0);
  for (const badSpeed of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => timeStretchSpeech(input, RATE, badSpeed), /Invalid speech speed/);
  }
  for (const badRate of [0, -16_000, Number.NaN]) {
    assert.throws(() => timeStretchSpeech(input, badRate, 1.5), /Invalid speech sample rate/);
  }
});

test("maintains exact unity gain on a constant signal across speeds and arbitrary lengths", () => {
  for (const length of [2000, 2116, 2117, 5000, 22_050]) {
    const dc = new Float32Array(length).fill(0.5);
    for (const speed of [0.75, 1.1, 1.25, 1.5, 1.75, 2.0]) {
      const out = timeStretchSpeech(dc, RATE, speed);
      assert.equal(out.length, Math.max(1, Math.round(length / speed)));
      for (let i = 0; i < out.length; i++) {
        assert.ok(Math.abs(out[i]! - 0.5) < 1e-5, `len=${length} speed=${speed} i=${i} val=${out[i]}`);
      }
    }
  }
});

test("preserves pitch and avoids clipping for male and female fundamental frequencies up to 2x", () => {
  for (const f0 of [105, 140, 210]) {
    const input = harmonicTone(f0, 1200, RATE, 0.6);
    for (const speed of [1.25, 1.5, 1.75, 2.0]) {
      const out = timeStretchSpeech(input, RATE, speed);
      assert.equal(out.length, Math.round(input.length / speed));
      const measured = estimateF0(out, RATE);
      assert.ok(Math.abs(measured - f0) / f0 < 0.04,
        `expected pitch near ${f0} Hz at ${speed}x, measured ${measured.toFixed(1)} Hz`);
      let peak = 0;
      let maxStep = 0;
      for (let i = 0; i < out.length; i++) {
        peak = Math.max(peak, Math.abs(out[i]!));
        if (i > 0) maxStep = Math.max(maxStep, Math.abs(out[i]! - out[i - 1]!));
      }
      assert.ok(peak <= 0.6001, `peak ${peak} exceeded input amplitude`);
      assert.ok(maxStep < 0.08, `unexpected click/discontinuity step ${maxStep} at ${speed}x`);
    }
  }
});

test("preserves all spoken bursts plus leading and trailing silence proportionally at faster speeds", () => {
  // Simulate 4 words with 260ms leading silence, 350ms trailing silence, and 120ms inter-word gaps.
  const totalMs = 2400;
  const totalSamples = Math.round((totalMs / 1000) * RATE);
  const input = new Float32Array(totalSamples);
  const wordSpecs = [
    { startMs: 260, endMs: 560, f0: 190 },
    { startMs: 680, endMs: 1020, f0: 210 },
    { startMs: 1140, endMs: 1520, f0: 185 },
    { startMs: 1640, endMs: 2050, f0: 175 },
  ];
  for (const { startMs, endMs, f0 } of wordSpecs) {
    const s0 = Math.round((startMs / 1000) * RATE);
    const s1 = Math.round((endMs / 1000) * RATE);
    for (let i = s0; i < s1; i++) {
      const fade = Math.min(1, (i - s0) / 220, (s1 - i) / 220);
      const t = i / RATE;
      input[i] = 0.5 * fade * (0.7 * Math.sin(2 * Math.PI * f0 * t) + 0.3 * Math.sin(4 * Math.PI * f0 * t));
    }
  }

  for (const speed of [1.25, 1.5, 1.75, 2.0]) {
    const out = timeStretchSpeech(input, RATE, speed);
    assert.equal(out.length, Math.round(totalSamples / speed));
    const bursts = activeBursts(out, RATE);
    assert.equal(bursts.length, wordSpecs.length, `expected all ${wordSpecs.length} bursts at ${speed}x, got ${JSON.stringify(bursts)}`);
    for (let i = 0; i < wordSpecs.length; i++) {
      const expectedStart = wordSpecs[i]!.startMs / speed;
      const expectedEnd = wordSpecs[i]!.endMs / speed;
      assert.ok(Math.abs(bursts[i]!.startMs - expectedStart) < 35, `burst ${i} start ${bursts[i]!.startMs}ms vs ${expectedStart}ms at ${speed}x`);
      assert.ok(Math.abs(bursts[i]!.endMs - expectedEnd) < 35, `burst ${i} end ${bursts[i]!.endMs}ms vs ${expectedEnd}ms at ${speed}x`);
    }
    const outDurMs = (out.length * 1000) / RATE;
    const trailingSilenceMs = outDurMs - bursts.at(-1)!.endMs;
    assert.ok(trailingSilenceMs >= (350 / speed) - 35, `trailing silence ${trailingSilenceMs}ms clipped at ${speed}x`);
  }
});

test("preserves short consonant-onset and trailing bursts across the entire clip up to 2x", () => {
  // Sweep a 2 ms burst from start to end (including interior frame boundaries such as 24 ms
  // and the final 2 ms tail when outLen is an exact multiple of hop).
  const hop = Math.round((24 * 0.25 * RATE) / 1000);
  const totalSamples = hop * 32; // exact multiple of hop at 1x and 2x (~192 ms)
  const burstSamples = Math.round(0.002 * RATE);
  const maxOffsetMs = Math.floor(((totalSamples - burstSamples) * 1000) / RATE);
  for (const speed of [1.25, 1.5, 1.75, 2.0]) {
    for (let offsetMs = 0; offsetMs <= maxOffsetMs; offsetMs += 2) {
      const input = new Float32Array(totalSamples);
      const s0 = Math.round((offsetMs / 1000) * RATE);
      let inEnergy = 0;
      for (let i = 0; i < burstSamples; i++) {
        const sample = 0.5 * Math.sin(2 * Math.PI * 2500 * (i / RATE));
        input[s0 + i] = sample;
        inEnergy += sample * sample;
      }
      const out = timeStretchSpeech(input, RATE, speed);
      let outEnergy = 0;
      for (let i = 0; i < out.length; i++) outEnergy += out[i]! * out[i]!;
      const rmsRatio = Math.sqrt(outEnergy / inEnergy);
      const minRms = offsetMs <= 140 ? 0.6 : 0.2;
      assert.ok(rmsRatio >= minRms,
        `2 ms burst at offset=${offsetMs} ms lost energy at ${speed}x: retained ${(rmsRatio * 100).toFixed(1)}% RMS`);
    }
    // Also check a burst pinned to the literal final 2 ms of the input buffer.
    const tailInput = new Float32Array(totalSamples);
    let tailInEnergy = 0;
    for (let i = 0; i < burstSamples; i++) {
      const sample = 0.5 * Math.sin(2 * Math.PI * 2500 * (i / RATE));
      tailInput[totalSamples - burstSamples + i] = sample;
      tailInEnergy += sample * sample;
    }
    const tailOut = timeStretchSpeech(tailInput, RATE, speed);
    let tailOutEnergy = 0;
    for (let i = 0; i < tailOut.length; i++) tailOutEnergy += tailOut[i]! * tailOut[i]!;
    const tailRmsRatio = Math.sqrt(tailOutEnergy / tailInEnergy);
    assert.ok(tailRmsRatio >= 0.9,
      `final 2 ms tail burst lost energy at ${speed}x: retained ${(tailRmsRatio * 100).toFixed(1)}% RMS`);
  }
});

test("preserves final tail samples when preceded by non-silent audio", () => {
  const hop = Math.round((24 * 0.25 * RATE) / 1000);
  const burstSamples = Math.round(0.002 * RATE);
  for (const speed of [1.25, 1.5, 1.75, 2.0]) {
    // Non-silent constant input with a distinct final sample must reproduce the final sample
    // across both hop-aligned and non-aligned lengths rather than picking an earlier equal match.
    for (const extra of [0, 13, hop - 1]) {
      const ones = new Float32Array(hop * 32 + extra).fill(1);
      ones[ones.length - 1] = 0;
      const out = timeStretchSpeech(ones, RATE, speed);
      assert.ok(Math.abs(out.at(-1)!) < 1e-4,
        `final sample was skipped at ${speed}x (extra=${extra}): got ${out.at(-1)}`);
    }
    // Non-silent voiced tone immediately followed by a distinct final 2 ms consonant burst.
    const n = hop * 32;
    const voicedWithTail = new Float32Array(n);
    for (let i = 0; i < n - burstSamples; i++) {
      voicedWithTail[i] = 0.2 * Math.sin((2 * Math.PI * 160 * i) / RATE);
    }
    let burstInEnergy = 0;
    for (let i = n - burstSamples; i < n; i++) {
      const sample = 0.6 * Math.sin((2 * Math.PI * 4000 * (i - (n - burstSamples))) / RATE);
      voicedWithTail[i] = sample;
      burstInEnergy += sample * sample;
    }
    const out = timeStretchSpeech(voicedWithTail, RATE, speed);
    let burstOutEnergy = 0;
    for (let i = out.length - burstSamples; i < out.length; i++) {
      burstOutEnergy += out[i]! * out[i]!;
    }
    const ratio = Math.sqrt(burstOutEnergy / burstInEnergy);
    assert.ok(ratio >= 0.9,
      `final 2 ms tail burst after voiced audio lost energy at ${speed}x: retained ${(ratio * 100).toFixed(1)}% RMS`);
  }
  // Short-clip fallback boundary: 1,000 Hz (hop = 8, winLen = 32) at 2x for both 7*hop+1
  // (57-sample output -> linearResample) and 8*hop+1 (65-sample output -> WSOLA).
  for (const outSamples of [7 * 8 + 1, 8 * 8 + 1]) {
    const shortOnes = new Float32Array(outSamples * 2).fill(1);
    shortOnes[shortOnes.length - 1] = 0;
    const shortOut = timeStretchSpeech(shortOnes, 1000, 2);
    assert.equal(shortOut.length, outSamples);
    assert.ok(Math.abs(shortOut.at(-1)!) < 1e-4,
      `final sample was skipped at 1000 Hz 2x (outLen=${outSamples}): got ${shortOut.at(-1)}`);
  }
});

test("handles ultra-short clips shorter than one WSOLA window cleanly", () => {
  const tiny = harmonicTone(200, 10, RATE, 0.4);
  const out = timeStretchSpeech(tiny, RATE, 2);
  assert.equal(out.length, Math.round(tiny.length / 2));
  assert.ok(out.every(sample => Number.isFinite(sample) && Math.abs(sample) <= 0.4001));
});
