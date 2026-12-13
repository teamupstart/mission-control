// Advance the real worker's clock independently from the executor.
import { existsSync } from "node:fs";
import { mock } from "node:test";
import { tsImport } from "tsx/esm/api";

const [start, firstReadAt, deadline, expireOnRead] = process.argv.slice(2);
mock.timers.enable({ apis: ["Date", "setTimeout"], now: Number(start) });
await tsImport("../../src/repository-mcp/server.ts", import.meta.url);
mock.timers.tick(Number(firstReadAt) - Date.now());

process.stdin.prependListener("data", function tickBeforeRequest() {
  if (existsSync(expireOnRead)) {
    process.stdin.off("data", tickBeforeRequest);
    mock.timers.tick(Number(deadline) - Date.now());
  }
});
