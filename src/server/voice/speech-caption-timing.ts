// The neural helper writes a fixed mono PCM16 header. Keep silence in
// the clock and ignore anything after the declared audio data.
export function pcmCaptionStarts(wav: Uint8Array, wordCount: number): number[] {
  if (wav.length < 44 || wordCount < 1) return [];
  const data = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const rate = data.getUint32(24, true);
  if (!rate || data.getUint16(20, true) !== 1 || data.getUint16(22, true) !== 1 || data.getUint16(34, true) !== 16) return [];
  const samples = Math.floor(Math.min(data.getUint32(40, true), wav.length - 44) / 2);
  const frame = Math.max(1, Math.round(rate / 100)); // 10 ms
  const ms = (sample: number) => sample * 1000 / rate;
  const audible = 0.003 * 32768; // same threshold as the listener
  const power: number[] = [];
  const resumptions = new Map<number, number>();
  let previous = -Infinity;
  let peak = 0;
  for (let i = 0; i < samples; i += frame) {
    let sum = 0;
    for (let j = i; j < Math.min(samples, i + frame); j++) {
      const value = data.getInt16(44 + 2 * j, true);
      sum += value * value;
      if (Math.abs(value) < audible) continue;
      if (j - previous >= rate / 10) resumptions.set(power.length, ms(j));
      previous = j;
    }
    power.push(sum / frame);
    peak = Math.max(peak, sum / frame);
  }
  const opening = resumptions.values().next().value;
  if (opening === undefined) return [];
  if (wordCount === 1) return [opening];

  // Track sustained speech with separate attack and release thresholds.
  // A real pause gives a precise restart sample. For connected speech,
  // wait until the middle of the next strong burst, past its leading edge.
  const bursts: number[] = [];
  let restart: number | undefined;
  const attack = Math.max(audible ** 2, peak / 16);
  const release = attack / 5;
  for (let i = 0; i < power.length; i++) {
    restart = resumptions.get(i) ?? restart;
    if (power[i]! < attack) continue;
    const begin = i;
    while (i < power.length && power[i]! >= release) i++;
    if (i - begin < 3) continue; // Ignore isolated clicks.
    bursts.push(restart ?? ms(Math.floor((begin + i) / 2) * frame));
    restart = undefined;
  }
  // A word can have multiple syllables. Keep the opening and assign
  // surplus bursts from the right so they cannot rush the next word.
  return [opening, ...bursts.slice(Math.max(1, bursts.length - wordCount + 1))];
}
