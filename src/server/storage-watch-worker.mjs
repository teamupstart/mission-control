import { watch } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { storageWatchEvents } from "./storage-watch-events.ts";

const events = storageWatchEvents(workerData.root);
watch(workerData.root, {recursive: true}, (_, name) => events.event(name));

// Serialize acknowledgments with posting-time stats. New filesystem events
// keep accumulating in the next batch while the current one reads its paths.
let work = Promise.resolve();
parentPort.on("message", msg => {
  if (msg.type === "walked") work = work.then(() => events.walked(msg));
  if (msg.type === "removed") work = work.then(() => events.removed(msg.key));
});
setInterval(() => {
  work = work.then(async () => {
    const report = await events.post();
    if (report) parentPort.postMessage(report);
  });
}, 5000);
parentPort.postMessage({type: "ready"});
