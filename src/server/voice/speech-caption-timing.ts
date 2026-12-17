// The neural helper writes a fixed mono PCM16 header. Keep silence in
// the clock and ignore anything after the declared audio data.
export function pcmCaptionStarts(wav: Uint8Array, wordCount: number): number[] {
  if (wav.length < 44 || wordCount < 1) return [];
  const data = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const rate = data.getUint32(24, true);
  if (!rate || data.getUint16(20, true) !== 1 || data.getUint16(22, true) !== 1 || data.getUint16(34, true) !== 16) return [];
  const samples = Math.floor(Math.min(data.getUint32(40, true), wav.length - 44) / 2);
  const frame = Math.max(1, Math.round(rate / 100)); // 10 ms
  const pause = rate / 10; // 100 ms
  const ms = (sample: number) => sample * 1000 / rate;
  const audible = 0.003 * 32768; // same threshold as the listener
  const power: number[] = [];
  const spans: { start: number; end: number }[] = [];
  let span: { start: number; end: number } | undefined;
  let previous = -Infinity;
  for (let i = 0; i < samples; i += frame) {
    let sum = 0;
    for (let j = i; j < Math.min(samples, i + frame); j++) {
      const value = data.getInt16(44 + 2 * j, true);
      sum += value * value;
      if (Math.abs(value) < audible) continue;
      if (j - previous >= pause) {
        if (span) span.end = previous + 1;
        span = { start: j, end: samples };
        spans.push(span);
      }
      previous = j;
    }
    power.push(sum / frame);
  }
  if (!span) return [];
  span.end = previous + 1;
  if (wordCount === 1) return [ms(spans[0]!.start)];

  // Reserve each distinct onset before using volume changes within a span.
  // Only discard single-sample impulses when sustained audio is present.
  const speech = spans.some(({ start, end }) => end - start >= 3 * frame)
    ? spans.filter(({ start, end }) => end - start > 1)
    : spans;
  const needed = wordCount - speech.length;
  if (needed === 0) return speech.map(({ start }) => ms(start));
  if (needed < 0) {
    // Find the group containing the last available word break. Pauses
    // less than 100 ms shorter than the group leader compete for its slots.
    const breaks = speech.slice(1).map(({ start }, i) => ({ start, gap: start - speech[i]!.end }));
    const gaps = breaks.map(({ gap }) => gap).sort((a, b) => b - a);
    let leader = gaps[0]!;
    for (const gap of gaps.slice(1, wordCount - 1)) {
      if (leader - gap >= pause) leader = gap;
    }

    // Stronger breaks delimit phrases. Give earlier phrases priority, but
    // take ambiguous cues within each phrase from the right so an opening
    // syllable doesn't advance the caption. Otherwise keep onset order.
    const starts = [speech[0]!.start];
    const candidates: { start: number; phrase: number }[] = [];
    for (const { start, gap } of breaks) {
      if (gap > leader) starts.push(start);
      else if (leader - gap < pause) candidates.push({ start, phrase: starts.length });
    }
    if (starts.length > 1) candidates.sort((a, b) => a.phrase - b.phrase || b.start - a.start);
    for (const { start } of candidates.slice(0, wordCount - starts.length)) starts.push(start);
    return starts.sort((a, b) => a - b).map(ms);
  }

  // Allocate words by active speech duration before choosing any burst
  // cues. Use each span's own level so a louder word cannot starve a quiet
  // phrase. Keep the original sample positions for the playback clock.
  const intervals = speech.map(({ start, end }) => {
    const first = Math.floor(start / frame);
    const limit = Math.ceil(end / frame);
    let peak = 0;
    for (let i = first; i < limit; i++) peak = Math.max(peak, power[i]!);
    const attack = Math.max(audible ** 2, peak / 16);
    const release = attack / 5;
    let active = 0;
    for (let i = first; i < limit; i++) {
      if (power[i]! >= release) active += Math.min(end, (i + 1) * frame) - Math.max(start, i * frame);
    }
    return { start, end, first, limit, attack, release, weight: active || end - start };
  });
  const total = intervals.reduce((sum, { weight }) => sum + weight, 0);
  const starts: number[] = [];
  let offset = 0;
  for (const [index, interval] of intervals.entries()) {
    const { start, end, first, limit, attack, release, weight } = interval;
    offset += weight;
    // Round cumulative counts to avoid drift and reserve every later onset.
    const target = Math.round(offset * wordCount / total);
    const remaining = intervals.length - index - 1;
    const through = Math.min(wordCount - remaining, Math.max(starts.length + 1, target));
    starts.push(ms(start));
    const slots = through - starts.length;
    if (!slots) continue;

    // The onset accounts for the first sustained burst. Only subsequent
    // bursts in this span can fill its remaining slots.
    const extras: number[] = [];
    let firstBurst = true;
    for (let i = first; i < limit; i++) {
      if (power[i]! < attack) continue;
      const begin = i;
      while (i < limit && power[i]! >= release) i++;
      if (i - begin < 3) continue;
      if (!firstBurst) extras.push(ms(Math.floor((begin + i) / 2) * frame));
      firstBurst = false;
    }
    if (extras.length >= slots) {
      starts.push(...extras.slice(-slots));
    } else {
      for (let j = 1; j <= slots; j++) starts.push(ms(start + j * (end - start) / (slots + 1)));
    }
  }
  return starts;
}
