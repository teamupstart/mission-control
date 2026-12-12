import { execFileSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import type { cleanupBinding } from "../../src/server/workflows/repository-artifact/cleanup-native.ts";
import { gypSourcesArgs, nativeAddonSources } from "../../scripts/native-addon-sources.mjs";
import { tempDir } from "../temp-root.mjs";

let fixture: ReturnType<typeof cleanupBinding> | undefined;

/** Build the production worker with two deterministic filesystem faults in a private test directory. */
export function cleanupWithSyscallFaults() {
  if (fixture) return fixture;
  const dir = tempDir("cleanup-syscalls-");
  const native = resolve("native/state-lock");
  for (const name of ["binding.gyp", "checkout_watch.h", "cleanup_payload.h", "cleanup_receipt.h"]) copyFileSync(join(native, name), join(dir, name));
  copyFileSync(join(native, "state_lock.cc"), join(dir, "production_state_lock.cc"));
  copyFileSync(new URL("../fixtures/repository-cleanup-syscalls.cc", import.meta.url), join(dir, "state_lock.cc"));
  const require = createRequire(import.meta.url);
  // Each `binding.gyp` reads its sources from `addon_sources`, filled from the platform table.
  const sources = gypSourcesArgs(nativeAddonSources("state-lock", process.platform));
  execFileSync(process.execPath, [require.resolve("node-gyp/bin/node-gyp.js"), "rebuild", "--directory", dir, ...sources], { stdio: "pipe" });
  fixture = require(join(dir, "build/Release/state_lock.node")) as ReturnType<typeof cleanupBinding>;
  return fixture;
}
