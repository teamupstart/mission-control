// Only the isolated daemon reads this clock. Leave it running through setup,
// then freeze it at the start of a recording and step it to the requested cue.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

if (process.env.MISSION_HOME && process.argv[1]?.endsWith("/dist/server/index.mjs")) {
  const marker = join(process.env.MISSION_HOME, "playback-elapsed-ms");
  const now = performance.now.bind(performance);
  performance.now = () => {
    if (!existsSync(marker)) return now();
    const start = Math.ceil(now());
    performance.now = () => start + Number(readFileSync(marker, "utf8"));
    return performance.now();
  };
}
