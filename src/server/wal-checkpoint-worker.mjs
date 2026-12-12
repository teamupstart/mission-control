// The daemon's WAL checkpointer. See `wal-checkpointer.ts` for why this runs on its own thread.
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

const { path, closed, minDelayMs, maxDelayMs, targetFrames } = workerData;
const done = new Int32Array(closed);
// This connection keeps SQLite's default `synchronous=FULL`: a pass syncs the log before it
// copies and the main file before it records the copy, whatever the writer's own setting.
const db = new DatabaseSync(path);
// PASSIVE never waits on and never blocks the daemon's writer or its readers. It copies what no
// open read transaction still needs, and a frame it leaves behind is copied by a later pass.
const checkpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
let delay = maxDelayMs;
let lastLog = 0;
let timer;

function pass() {
  const { log } = checkpoint.get();
  // `log` counts frames since the writer last restarted the log, so a smaller count means it
  // restarted. Only the pace depends on this estimate: every pass copies all it can either way.
  const written = log < lastLog ? log : log - lastLog;
  lastLog = log;
  if (written >= targetFrames) delay = Math.max(minDelayMs, delay / 2);
  else if (written < targetFrames / 4) delay = Math.min(maxDelayMs, delay * 2);
  timer = setTimeout(pass, delay);
}

parentPort.on("message", message => {
  if (message !== "close") return;
  clearTimeout(timer);
  try {
    db.close();
  } finally {
    Atomics.store(done, 0, 1);
    Atomics.notify(done, 0);
    parentPort.close();
  }
});
parentPort.postMessage("ready");
pass();
