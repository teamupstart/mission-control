// Linux custom-words measurement: decode every corpus clip with sherpa-onnx, without hotwords and
// with the custom words as the listener's scored hotwords, at each boost. A clip naming no custom
// word that decodes differently is a false replacement. Writes the counts and every decode as JSON.
//
//   python3 scripts/voice-custom-words/corpus.py
//   node --import tsx scripts/voice-custom-words/sherpa-measure.ts <model dir> .tmp/voice-custom-words/audio <report.json>
//
// The model dir holds tokens.txt and encoder/decoder/joiner .onnx files, such as the pinned test
// model test/helpers/voice-test-model.ts caches for the Linux recognizer job.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sherpa from "sherpa-onnx-node";
import { listenerHotwords } from "../../src/voice-listener/words.ts";
import { readRecording } from "../../src/voice-listener/recording.ts";
import { VOICE_CUSTOM_WORD_BOOSTS } from "../../src/shared/voice-custom-words.ts";

const [modelDir, corpusDir, out] = process.argv.slice(2);
if (!modelDir || !corpusDir || !out) throw new Error("Usage: sherpa-measure.ts <model dir> <corpus dir> <report.json>");
const tokens = join(modelDir, "tokens.txt");
const vocabulary = new Set(readFileSync(tokens, "utf8").split(/\r?\n/u).map(row => row.split(" ")[0]!));
const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: { transducer: { encoder: join(modelDir, "encoder.onnx"), decoder: join(modelDir, "decoder.onnx"),
    joiner: join(modelDir, "joiner.onnx") }, tokens, numThreads: 2, provider: "cpu", modelType: "nemo_transducer" },
  decodingMethod: "modified_beam_search",
});
interface Corpus { words: { word: string; heardAs: string[] }[]; clips: { id: string; text: string; word?: string }[] }
const corpus = JSON.parse(readFileSync(join(corpusDir, "corpus.json"), "utf8")) as Corpus;
const bare = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ");
async function decode(samples: Float32Array, hotwords: string | undefined): Promise<string> {
  const stream = recognizer.createStream(hotwords);
  stream.acceptWaveform({ samples, sampleRate: 16000 });
  return (await recognizer.decodeAsync(stream)).text;
}
const report: Record<string, unknown> = { clips: corpus.clips.length, withWord: corpus.clips.filter(clip => clip.word).length };
const rows: unknown[] = [];
for (const boost of VOICE_CUSTOM_WORD_BOOSTS) {
  const hotwords = listenerHotwords([], corpus.words.map(entry => ({ ...entry, boost })), vocabulary);
  let falseReplacements = 0, hits = 0, plainHits = 0;
  for (const clip of corpus.clips) {
    const samples = readRecording(join(corpusDir, clip.id + ".wav"));
    const plain = await decode(samples, undefined), boosted = await decode(samples, hotwords);
    const changed = bare(plain) !== bare(boosted);
    if (clip.word) {
      const has = (text: string) => ` ${bare(text)} `.includes(` ${bare(clip.word!)} `);
      if (has(plain)) plainHits++;
      if (has(boosted)) hits++;
      else if (changed) falseReplacements++;
    } else if (changed) falseReplacements++;
    rows.push({ boost, id: clip.id, plain, boosted });
  }
  report[boost] = { falseReplacements, hits, plainHits };
}
writeFileSync(out, JSON.stringify({ ...report, rows }, null, 2) + "\n");
console.log(JSON.stringify(report));
