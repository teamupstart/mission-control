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
  // 75% overlap (hop = winLen / 4) keeps adjacent input frames overlapping by 50% even at 2x
  // speed, so short plosive bursts following silence never fall into a zero-gain window boundary.
  const hop = Math.max(8, Math.round((WINDOW_MS * 0.25 * sampleRate) / 1000));
  const winLen = hop * 4;
  if (n < winLen || outLen < winLen) return linearResample(input, outLen, speed);

  // Periodic Hann window scaled for exact 75% constant overlap-add:
  // win[i] + win[i + hop] + win[i + 2 * hop] + win[i + 3 * hop] === 1.
  const win = new Float32Array(winLen);
  for (let i = 0; i < winLen; i++) {
    win[i] = 0.25 * (1 - Math.cos((2 * Math.PI * i) / winLen));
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

  // Frame 0 opening compensation: keep exact unity gain across [0, 3 * hop) where earlier frames
  // do not exist, then crossfade out on [3 * hop, winLen) where frames 1..3 overlap.
  for (let i = 0; i < hop; i++) out[i] = input[i]!;
  for (let i = 0; i < hop; i++) out[hop + i] = input[hop + i]! * (1 - win[i]!);
  for (let i = 0; i < hop; i++) out[2 * hop + i] = input[2 * hop + i]! * (1 - win[i]! - win[hop + i]!);
  for (let i = 3 * hop; i < winLen; i++) out[i] = input[i]! * win[i]!;

  const overlapLen = 3 * hop;
  const tailStart = outLen - winLen;
  const inTailStart = n - winLen;
  const useFullTail = outLen >= winLen * 2 && n >= winLen * 2;
  const lastOutPos = Math.floor((outLen - 1) / hop) * hop;
  const lastMaxStart = n - (outLen - lastOutPos);
  let prevInPos = 0;
  for (let outPos = hop; outPos < outLen; outPos += hop) {
    const frameLen = Math.min(winLen, outLen - outPos);
    const maxStart = n - frameLen;
    // Anchor the frame schedule to both endpoints so trailing samples are never left unread:
    // full-size frames span [0, n - winLen], and closing frames pin directly to maxStart so the
    // correlation search cannot pull them earlier and skip final samples after non-silent audio.
    const pinnedTail = useFullTail ? outPos >= tailStart : outPos === lastOutPos;
    const rawNominal = useFullTail
      ? (outPos >= tailStart ? maxStart : Math.round((outPos * inTailStart) / tailStart))
      : Math.round((outPos * lastMaxStart) / lastOutPos);
    const nominal = Math.min(maxStart, Math.max(0, rawNominal));
    const cmpLen = Math.min(overlapLen, frameLen);
    const nat = prevInPos + hop;
    let bestPos = nominal;

    if (!pinnedTail && cmpLen > 0 && nat + cmpLen <= n && maxStart > 0) {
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
