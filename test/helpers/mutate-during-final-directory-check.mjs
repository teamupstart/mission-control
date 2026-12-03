import childProcess from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { workerData } from "node:worker_threads";

const { addonPath, checkout } = workerData;
const require = createRequire(import.meta.url);
const native = require(addonPath);
const leaf = Buffer.from("leaf");
let confirmed = false;
let mutated = false;
const spawnSync = childProcess.spawnSync;
childProcess.spawnSync = (command, args, options) => {
  const result = spawnSync(command, args, options);
  if (args.at(-1) === "ignored" && result.status === 0) confirmed = true;
  return result;
};
syncBuiltinESMExports();

require.cache[addonPath].exports = Object.create(native, {
  openPlanDirectory: {
    value(parent, name) {
      if (confirmed && !mutated && name.equals(leaf)) {
        writeFileSync(join(checkout, "deps/sibling/late.go"), "package residue\n");
        mutated = true;
      }
      return native.openPlanDirectory(parent, name);
    },
  },
});

await import("../../src/server/worktrees/pooled-check-walk-worker.mjs");
