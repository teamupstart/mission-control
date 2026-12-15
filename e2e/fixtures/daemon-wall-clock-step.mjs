// Only this isolated daemon changes its wall clock. Timers and the browser's clock stay monotonic.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

if (process.env.MISSION_HOME && process.argv[1]?.endsWith("/dist/server/index.mjs")) {
  const marker = join(process.env.MISSION_HOME, "step-daemon-clock-back");
  const now = Date.now;
  Date.now = () => {
    if (!existsSync(marker)) return now();
    const step = Number(readFileSync(marker, "utf8")) || 60_000;
    Date.now = () => now() - step;
    return Date.now();
  };
}
