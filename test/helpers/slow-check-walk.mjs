import { setTimeout as delay } from "node:timers/promises";

await delay(700);
await import("../../src/server/worktrees/pooled-check-walk-worker.mjs");
