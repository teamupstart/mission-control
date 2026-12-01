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
  const durationMs = wav.readUInt32LE(40) * 1000 / wav.readUInt32LE(28);
  process.on("message", ({ id, type, voice, text }) => {
    if (type === "warm") process.send({ id, ready: true });
    else if (type === "synthesize" && typeof voice === "string" && voice.startsWith("supertonic-3/")) {
      process.send({ id, wav: Buffer.concat([wav, Buffer.from(SYNTH_TAG + JSON.stringify({ voice, text }))]), durationMs });
    } else process.send({ id, failed: true });
  });
  process.once("disconnect", () => process.exit(0));
} else if (process.argv[1] === fileURLToPath(new URL("../../dist/server/index.mjs", import.meta.url))) {
  const helper = fileURLToPath(new URL("../../dist/voice-speaker/synth.mjs", import.meta.url));
  const fork = childProcess.fork;
  childProcess.fork = (path, ...args) => fork(path === helper ? fixture : path, ...args);
  syncBuiltinESMExports();
}
