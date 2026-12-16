// Pitch-preserving Waveform Similarity Overlap-Add (WSOLA) time-scale modification for mono speech.
//
// Supertonic 3 applies its `speed` argument only by dividing the utterance duration predictor's
// scalar output (`duration /= speed`), without conditioning its flow-matching denoiser or shrinking
// its fixed leading/trailing silence. Above 1x that squeezes or clips spoken words and can collapse
// short phrases into silence. Synthesizing at 1x and time-stretching the PCM preserves every word,
// pitch, leading/trailing silence proportions, and exact WAV duration for playback, captions, and
// echo cancellation.

const WINDOW_MS = 24;
const SEARCH_MS = 15;
const COARSE_TARGET_HZ = 11_025;
const MIN_ENERGY_PER_SAMPLE = 1e-8;
const CORRELATION_EPS = 1e-12;

function linearResample(input: Float32Array, outLen: number, speed: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = Math.min(n - 1, i * speed);
    const lo = Math.floor(pos);
    const hi = Math.min(n - 1, lo + 1);
    const frac = pos - lo;
    out[i] = input[lo]! * (1 - frac) + input[hi]! * frac;
  }
  return out;
}

/**
 * Time-scale mono PCM samples by `speed` (> 1 is faster/shorter, < 1 is slower/longer) while
 * preserving pitch and vocal timbre. Returns `input` unchanged when `speed` is effectively 1.
 */
export function timeStretchSpeech(input: Float32Array, sampleRate: number, speed: number): Float32Array {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new Error("Invalid speech sample rate");
  if (!Number.isFinite(speed) || speed <= 0) throw new Error("Invalid speech speed");
  if (input.length === 0 || Math.abs(speed - 1) < 1e-6) return input;

  const n = input.length;
  const outLen = Math.max(1, Math.round(n / speed));
  const halfWin = Math.max(16, Math.round((WINDOW_MS * 0.5 * sampleRate) / 1000));
  const winLen = halfWin * 2;
  if (n < winLen || outLen < winLen) return linearResample(input, outLen, speed);

  // Periodic Hann window satisfies exact 50% constant overlap-add: win[i] + win[i + halfWin] === 1.
  const win = new Float32Array(winLen);
  for (let i = 0; i < winLen; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / winLen));
  }

  // Cumulative energy allows O(1) slice energy lookup for normalized cross-correlation.
  const cumSq = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const s = input[i]!;
    cumSq[i + 1] = cumSq[i]! + s * s;
  }

  const out = new Float32Array(outLen);
  const searchRadius = Math.max(1, Math.round((SEARCH_MS * sampleRate) / 1000));
  const coarseStep = Math.max(1, Math.floor(sampleRate / COARSE_TARGET_HZ));

  // Frame 0: unity gain on the opening half-window so the start is never artificially faded in,
  // and the falling Hann half on [halfWin, winLen) to crossfade into frame 1.
  for (let i = 0; i < halfWin; i++) out[i] = input[i]!;
  for (let i = halfWin; i < winLen; i++) out[i] = input[i]! * win[i]!;

  let prevInPos = 0;
  for (let outPos = halfWin; outPos < outLen; outPos += halfWin) {
    const frameLen = Math.min(winLen, outLen - outPos);
    const maxStart = n - frameLen;
    const nominal = Math.min(maxStart, Math.max(0, Math.round(outPos * speed)));
    const cmpLen = Math.min(halfWin, frameLen);
    const nat = prevInPos + halfWin;
    let bestPos = nominal;

    if (cmpLen > 0 && nat + cmpLen <= n && maxStart > 0) {
      const energyFloor = cmpLen * MIN_ENERGY_PER_SAMPLE;
      const natEnergy = cumSq[nat + cmpLen]! - cumSq[nat]!;
      if (natEnergy > energyFloor) {
        const lo = Math.max(0, nominal - searchRadius);
        const hi = Math.min(maxStart, nominal + searchRadius);

        let coarseBest = nominal;
        let foundCoarse = false;
        let bestScore = -Infinity;
        for (let cand = lo; cand <= hi; cand += coarseStep) {
          const candEnergy = cumSq[cand + cmpLen]! - cumSq[cand]!;
          if (candEnergy <= energyFloor) continue;
          let dot = 0;
          for (let j = 0; j < cmpLen; j += coarseStep) dot += input[nat + j]! * input[cand + j]!;
          const score = (dot * coarseStep) / Math.sqrt(natEnergy * candEnergy + CORRELATION_EPS);
          if (score > bestScore) {
            bestScore = score;
            coarseBest = cand;
            foundCoarse = true;
          }
        }

        if (foundCoarse) {
          const fineLo = Math.max(lo, coarseBest - coarseStep);
          const fineHi = Math.min(hi, coarseBest + coarseStep);
          bestScore = -Infinity;
          for (let cand = fineLo; cand <= fineHi; cand++) {
            const candEnergy = cumSq[cand + cmpLen]! - cumSq[cand]!;
            if (candEnergy <= energyFloor) continue;
            let dot = 0;
            for (let j = 0; j < cmpLen; j++) dot += input[nat + j]! * input[cand + j]!;
            const score = dot / Math.sqrt(natEnergy * candEnergy + CORRELATION_EPS);
            if (score > bestScore) {
              bestScore = score;
              bestPos = cand;
            }
          }
        }
      }
    }

    for (let i = 0; i < frameLen; i++) {
      out[outPos + i] = out[outPos + i]! + input[bestPos + i]! * win[i]!;
    }
    prevInPos = bestPos;
  }

  return out;
}
