import assert from "node:assert/strict";
import { lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workerData } from "node:worker_threads";

const nested = join(workerData.checkout, "deps/Checkout");
const before = lstatSync(nested, { bigint: true });
writeFileSync(join(nested, "older/leaf/late.go"), "package residue\n");
const after = lstatSync(nested, { bigint: true });
assert.equal(after.ctimeNs, before.ctimeNs);
assert.equal(after.mtimeNs, before.mtimeNs);
await import("../../src/server/worktrees/pooled-check-walk-worker.mjs");
