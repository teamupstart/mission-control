import { closeSync, constants, openSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { workerData } from "node:worker_threads";

const { addonPath, checkout } = workerData;
const require = createRequire(import.meta.url);
const native = require(addonPath);
const fifo = join(checkout, "deps/Checkout/stalled-fifo");
const delayed = Buffer.from("late-open");

// Delay just one native open. The production walk still owns the returned descriptor
// and runs its normal deadline check and cleanup.
require.cache[addonPath].exports = Object.create(native, {
  openPlanDirectory: {
    value(parent, name) {
      if (!name.equals(delayed)) return native.openPlanDirectory(parent, name);
      writeFileSync(fifo + ".opening", "");
      closeSync(openSync(fifo, constants.O_RDONLY));
      const fd = native.openPlanDirectory(parent, name);
      try {
        writeFileSync(fifo + ".released", "");
        return fd;
      } catch (error) {
        closeSync(fd);
        throw error;
      }
    },
  },
});

await import("../../src/server/worktrees/pooled-check-walk-worker.mjs");
