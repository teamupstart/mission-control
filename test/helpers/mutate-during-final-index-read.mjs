import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { workerData } from "node:worker_threads";

const { checkout } = workerData;
const instruction = join(dirname(checkout), "final-index-mutation.json");
const mutation = fs.existsSync(instruction) ? JSON.parse(fs.readFileSync(instruction, "utf8")) : {};
const index = fs.statSync(join(checkout, "deps/ZCheckout/.git/index"), { bigint: true });
const readSync = fs.readSync;
let reads = 0;
fs.readSync = (fd, ...args) => {
  const bytes = readSync(fd, ...args);
  if (bytes > 0) {
    const { dev, ino } = fs.fstatSync(fd, { bigint: true });
    // This fixture's index fits in one buffer. Two reads bracket the final Git listing.
    // The third is the final digest, after all Git subprocesses have exited.
    if (dev === index.dev && ino === index.ino && ++reads === 3) {
      if (mutation.replace) {
        const path = join(checkout, mutation.replace);
        fs.renameSync(path + ".next", path);
      } else {
        const path = join(checkout, mutation.edit ?? "deps/Checkout/older/leaf/late.go");
        fs.writeFileSync(path, mutation.content ?? "package residue\n");
      }
    }
  }
  return bytes;
};
syncBuiltinESMExports();
await import("../../src/server/worktrees/pooled-check-walk-worker.mjs");
