import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, openSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const stalledCheckWalkUrl = new URL("./stalled-check-walk.mjs", import.meta.url);

export function stallCheckWalk(nested: string) {
  const fifo = join(nested, "stalled-fifo");
  execFileSync("mkfifo", [fifo]);
  const started = () => existsSync(fifo + ".opening");
  return {
    started,
    async release() {
      if (!started()) return;
      const writer = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
      try {
        const deadline = performance.now() + 5_000;
        while (!existsSync(fifo + ".released")) {
          if (performance.now() >= deadline) throw new Error("stalled check walk did not release its fixture FIFO");
          await delay(10);
        }
      } finally {
        closeSync(writer);
      }
    },
  };
}
