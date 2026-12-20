// Only the isolated daemon reads this clock. The live run window is measured on
// `process.uptime()`, so a spec that needs its deadline to pass at a chosen moment writes the
// step in milliseconds to the marker. Until then the window runs on the real clock.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

if (process.env.MISSION_HOME && process.argv[1]?.endsWith("/dist/server/index.mjs")) {
  const marker = join(process.env.MISSION_HOME, "step-daemon-uptime");
  const uptime = process.uptime.bind(process);
  process.uptime = () => {
    if (!existsSync(marker)) return uptime();
    const stepSeconds = Number(readFileSync(marker, "utf8")) / 1000;
    process.uptime = () => uptime() + stepSeconds;
    return process.uptime();
  };
}
