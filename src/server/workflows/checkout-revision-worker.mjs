import { parentPort, workerData } from "node:worker_threads";
import { readCheckoutRevision } from "./checkout-revision.ts";
import { checkoutPathObserver } from "./checkout-watch.ts";
import { confirmTranscriptCut } from "../transcript-boundary.ts";

const { checkout, retained, gitPath, env, transcript } = workerData;
const deadline = performance.now() + 600_000;
const watch = workerData.watchId === undefined ? undefined : checkoutPathObserver(workerData.watchId);
let head, inventory, failure;
const checkoutRevision = (arm = false) => checkout === null ? null : readCheckoutRevision(checkout, retained, deadline, gitPath, env, "capture", undefined,
  arm ? watch?.arm : undefined, arm ? (oid, paths) => { head = oid; inventory = paths; } : undefined, reason => { failure = reason; });
const revision = checkoutRevision(true);
const observe = accepting => version => new Promise(resolve => {
  parentPort.once("message", resolve);
  parentPort.postMessage({ handoff: version, accepting });
});
const cut = transcript && (checkout === null || revision)
  ? await confirmTranscriptCut(transcript.path, transcript.offset, transcript.seal, () => checkoutRevision() === revision,
    workerData.handoff ? observe(false) : undefined, workerData.accept ? observe(true) : undefined, workerData.scratch)
  : transcript && checkout !== null ? { changed: "unverifiable checkout revision" } : {};
parentPort.postMessage({ revision, head, inventory, partialWatch: watch?.incomplete, ...cut, ...(failure && { changed: failure }) });
