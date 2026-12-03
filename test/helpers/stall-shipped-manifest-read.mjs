import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { workerData } from "node:worker_threads";

const { checkout, packages } = workerData;
const manifest = fs.statSync(join(checkout, packages[0].root, "package.json"), { bigint: true });
const fifo = join(checkout, "deps/Checkout/stalled-fifo");
const readSync = fs.readSync;
let stalled = false;
fs.readSync = (fd, ...args) => {
  if (!stalled) {
    const { dev, ino } = fs.fstatSync(fd, { bigint: true });
    if (dev === manifest.dev && ino === manifest.ino) {
      stalled = true;
      fs.writeFileSync(fifo + ".opening", "");
      fs.closeSync(fs.openSync(fifo, fs.constants.O_RDONLY));
      fs.writeFileSync(fifo + ".released", "");
    }
  }
  return readSync(fd, ...args);
};
syncBuiltinESMExports();
await import("../../src/server/worktrees/pooled-check-walk-worker.mjs");
