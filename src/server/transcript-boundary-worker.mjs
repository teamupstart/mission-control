import { parentPort, workerData } from "node:worker_threads";
import { captureHandoffBoundaries, copiedPrefixProof, initialTranscriptCut, verifiedPrefixDigest, verifyLiveTranscriptPrefix } from "./transcript-boundary.ts";

const { operation, path, through, offset, identity, offsets, includeEof } = workerData;
if (operation === "initial") parentPort.postMessage(initialTranscriptCut(path, through));
else if (operation === "verifyParsed") parentPort.postMessage(verifiedPrefixDigest(workerData.fd, offset, identity, workerData.parsed));
else if (operation === "copyProof") parentPort.postMessage(copiedPrefixProof(path, offset, identity));
else if (operation === "admission") parentPort.postMessage(await confirmAdmission());
else parentPort.postMessage(captureHandoffBoundaries(path, offsets, includeEof));

async function confirmAdmission() {
  const before = verifyLiveTranscriptPrefix(path, offset, workerData.seal);
  if ("changed" in before) return before;

  // Offer an actual byte-verified revision, not a fresh stat. Keep it fixed.
  // The daemon can see a later EOF even before this message is delivered. The
  // second independent proof is what establishes continuity through its cut.
  const reply = new Promise(resolve => parentPort.once("message", resolve));
  parentPort.postMessage({ offer: before.version });
  const cut = await reply;
  if ("changed" in cut) return cut;
  const after = verifyLiveTranscriptPrefix(path, offset, workerData.seal);
  return "changed" in after ? after : { version: cut.version, materialVersion: before.version };
}
