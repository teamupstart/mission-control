// Spoken inbox announcements need every built-in voice, not only F4. Substitute the neural
// helper fork so the real daemon synthesizes any Supertonic 3 voice, and tag each WAV after its
// data chunk with the voice and line it was asked for. The fake listener fetches the WAV, so a
// spec can read exactly what reached synthesis without a real model or a speaker.
import childProcess from "node:child_process";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

export const SYNTH_TAG = "\nMC-SYNTH:";

const fixture = fileURLToPath(import.meta.url);
if (process.argv[1] === fixture) {
  const wav = readFileSync(new URL("../../test/fixtures/voice/steve-check-the-build.wav", import.meta.url));
  process.on("message", ({ id, type, voice, text }) => {
    if (type === "warm") process.send({ id, ready: true });
    else if (type === "synthesize" && typeof voice === "string" && voice.startsWith("supertonic-3/")) {
      // Trim trailing silence only. Steve lasts until ~620 ms, followed by
      // silence until "check" at ~1,000 ms. The old equal split puts it at 450 ms.
      const recorded = text === "Steve, check the build.";
      const japanese = text === "テストは成功しました" && process.env.MC_E2E_JAPANESE_WAV;
      let audio = japanese ? readFileSync(japanese) : recorded ? Buffer.from(wav.subarray(0, 44 + 1800 * 32)) : wav;
      if (text === "Build passed - deploy next.") {
        // Three connected words, then a final word with three volume bursts.
        audio = Buffer.from(wav).fill(0, 44);
        audio.fill(16, 44 + 200 * 32, 44 + 800 * 32);
        for (const start of [1200, 1260, 1320]) audio.fill(16, 44 + start * 32, 44 + (start + 40) * 32);
      } else if (text === "The probe passed." || text === "Nothing is blocked.") {
        audio = Buffer.from(wav).fill(0, 44);
        if (text === "The probe passed.") {
          // The 110 ms pause inside the opening word exceeds the 105 ms word break.
          for (const start of [200, 350, 495, 1200]) audio.fill(16, 44 + start * 32, 44 + (start + 40) * 32);
        } else {
          // In the final part a 105 ms word break precedes two 110 ms gaps inside one word.
          for (const start of [200, 325]) audio.fill(16, 44 + start * 32, 44 + (start + 20) * 32);
          for (const start of [1200, 1350, 1500]) audio.fill(16, 44 + start * 32, 44 + (start + 40) * 32);
        }
      }
      // Three seconds more, for a spec that reads late answers while the line plays in real time.
      const long = text.includes("on a slow network");
      if (long) audio = Buffer.concat([audio, Buffer.alloc(3000 * 32)]);
      if (recorded || long) {
        audio.writeUInt32LE(audio.length - 8, 4);
        audio.writeUInt32LE(audio.length - 44, 40);
      }
      process.send({ id, wav: Buffer.concat([audio, Buffer.from(SYNTH_TAG + JSON.stringify({ voice, text }))]),
        durationMs: audio.readUInt32LE(40) * 1000 / audio.readUInt32LE(28) });
    } else process.send({ id, failed: true });
  });
  process.once("disconnect", () => process.exit(0));
} else if (process.argv[1] === fileURLToPath(new URL("../../dist/server/index.mjs", import.meta.url))) {
  const helper = fileURLToPath(new URL("../../dist/voice-speaker/synth.mjs", import.meta.url));
  const fork = childProcess.fork;
  childProcess.fork = (path, ...args) => {
    if (path !== helper) return fork(path, ...args);
    const [argv, options] = args;
    return fork(fixture, argv, { ...options, env: { ...options.env, MC_E2E_JAPANESE_WAV: process.env.MC_E2E_JAPANESE_WAV } });
  };
  syncBuiltinESMExports();
}
