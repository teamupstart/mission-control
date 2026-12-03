import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import type { FullConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { snapshotWebBuild } from "./fixtures/web-build.ts";

import {
  acquireE2eHostLease,
  assertE2eWorkerLimit,
  E2E_MAX_WORKERS,
} from "./host-lease.ts";

export default async function globalSetup(config: FullConfig): Promise<() => Promise<void>> {
  assertE2eWorkerLimit(config.workers);
  const lease = await acquireE2eHostLease({
    workers: config.workers,
    onWait: (owner) => {
      if (!owner) {
        console.log("[e2e] waiting for the host lease; owner metadata is not available yet");
        return;
      }
      console.log(
        `[e2e] waiting for the host lease held by pid ${owner.pid} from ${owner.cwd} `
        + `since ${owner.acquiredAt}`,
      );
    },
  });
  console.log(
    `[e2e] acquired the host lease with ${config.workers}/${E2E_MAX_WORKERS} workers `
    + `(pid ${lease.owner.pid})`,
  );
  let build: ReturnType<typeof snapshotWebBuild>;
  try {
    // Build once before the real-model specs share the release XCTest bundle. SwiftPM
    // holds its build directory lock throughout a five-minute recording under swift test.
    if (process.platform === "darwin" && process.env.MISSION_LONG_VOICE_MODELS) {
      const args = ["-c", "release", "--package-path", "native/voice-listener"];
      const swift = spawn("swift", ["test", ...args, "--disable-swift-testing", "--filter", "testLocateDesktopCaptureBundle"],
        { stdio: ["ignore", "pipe", "inherit"] });
      const [[code, signal], output] = await Promise.all([once(swift, "close"), text(swift.stdout)]);
      if (code !== 0) throw new Error(`SwiftPM bundle lookup failed (${signal ?? code}).\n${output}`);
      const bundle = /^Desktop capture XCTest bundle: (.+)$/m.exec(output)?.[1];
      if (!bundle) throw new Error(`SwiftPM did not identify the desktop capture XCTest bundle.\n${output}`);
      process.env.MISSION_LONG_VOICE_TEST_BUNDLE = bundle;
    }
    build = snapshotWebBuild(fileURLToPath(new URL("../dist/web", import.meta.url)));
    process.env.MC_E2E_WEB_SNAPSHOT = build.directory;
  } catch (error) {
    await lease.release();
    throw error;
  }
  return async () => {
    try { build.dispose(); }
    finally {
      delete process.env.MC_E2E_WEB_SNAPSHOT;
      await lease.release();
      console.log(`[e2e] released the host lease (pid ${lease.owner.pid})`);
    }
  };
}
