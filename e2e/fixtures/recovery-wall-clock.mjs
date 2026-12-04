// Only this isolated daemon moves its wall clock forward, so a spec can reach a recovery link's
// deadline without waiting days. Once `advance-recovery-clock` appears in MISSION_HOME, Date.now
// returns real time plus the milliseconds it holds. Timers and the browser's clock are unchanged.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

if (process.env.MISSION_HOME && /\/dist\/server\/[^/]+\.mjs$/.test(process.argv[1] ?? "")) {
  const marker = join(process.env.MISSION_HOME, "advance-recovery-clock");
  const now = Date.now;
  Date.now = () => {
    if (!existsSync(marker)) return now();
    const offset = Number(readFileSync(marker, "utf8"));
    Date.now = () => now() + offset;
    return Date.now();
  };
}
