import { existsSync, lstatSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { workerData } from "node:worker_threads";

const { checkout } = workerData;
const saved = join(dirname(checkout), "saved-component");
const relative = lstatSync(saved).isFile() ? "node_modules/flatted/golang/pkg/flatted/flatted.go"
  : existsSync(join(saved, "package.json")) ? "node_modules/flatted" : "deps/Checkout";
const target = join(checkout, relative);
renameSync(target, join(dirname(checkout), "examined-component"));
renameSync(saved, target);
await import("../../src/server/worktrees/pooled-check-walk-worker.mjs");
