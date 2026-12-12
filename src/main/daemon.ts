// Daemon supervisor.
//
// The daemon is the same Node server the web app has always used. Here it runs
// as an Electron `utilityProcess` (a real Node runtime outside the renderer
// sandbox) executing the esbuild bundle at dist/server/index.mjs. `node:sqlite`
// works under Electron's bundled Node (verified on Electron 43 / Node 24), so
// nothing about the daemon changes.
//
// Adopt-or-spawn: if a daemon already answers on the port (a LaunchAgent or
// `make up`), we adopt it and never spawn a second one that would fight over the
// port. We only supervise/stop a daemon we started. Development does not call
// this supervisor; `dev:server` owns that daemon lifecycle.

import { BASE_URL, PORT } from "@shared/harness-runtime.mjs";
import { migrationPortOccupied } from "../../scripts/migration-runtime.mjs";
import {
  DAEMON_LIVE_DURATION_EXIT_CODE,
  DAEMON_LIVE_DURATION_REFUSED_EXIT_CODE,
  DAEMON_PROTOCOL_CAPABILITIES,
  daemonHealthCompatibility,
  type DaemonCompatibility,
} from "@shared/daemon-protocol.ts";
import { executableChildEnv } from "../server/executables/locator.ts";
import { serveProductIssueAuthorization } from "./product-issue-authorization.ts";
import { serveSessionControlAuthorization } from "./session-control-authorization.ts";
import { superviseUtilityProcess } from "./utility-supervisor.ts";
import { serveDesktopVoiceVerifier } from "../server/voice/desktop-verifier.ts";

export interface DaemonController {
  /** True when an existing daemon was reused rather than spawned by us. */
  adopted: boolean;
  /**
   * Resolves once a daemon we spawned has run its own shutdown and exited - which is where its
   * workflow checks' process groups are torn down through the lease path. An adopted daemon is
   * not ours to stop, so that resolves at once.
   */
  stop: () => Promise<void>;
}

const HEALTH_URL = `${BASE_URL}/api/health`;
const REQUIRED_DAEMON_CAPABILITY =
  DAEMON_PROTOCOL_CAPABILITIES.daemonExecutableEnvironment;

/**
 * One health probe that distinguishes an absent daemon from an older running daemon.
 * Treating both as merely unhealthy would make Electron spawn into an occupied port.
 */
export async function daemonCompatibility(timeoutMs = 800, signal?: AbortSignal): Promise<DaemonCompatibility> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetch(HEALTH_URL, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!res.ok) return "unreachable";
    return daemonHealthCompatibility(await res.json() as unknown, REQUIRED_DAEMON_CAPABILITY);
  } catch {
    return "unreachable";
  }
}

/** True only when the daemon is healthy and speaks this desktop build's wire contract. */
export async function daemonHealthy(timeoutMs = 800, signal?: AbortSignal): Promise<boolean> {
  return await daemonCompatibility(timeoutMs, signal) === "compatible";
}

export interface StartDaemonOptions {
  /** Absolute path to the bundled server entry (dist/server/index.mjs). */
  serverEntry: string;
  voiceVerifier?: () => string | undefined;
  /** A committed relocation must start its own assets, never adopt the old daemon. */
  requireFresh?: boolean;
  /** Absolute path to the built web UI the daemon should serve. */
  webDir: string;
  /** Where to append the daemon's stdout/stderr. */
  logPath: string;
  /** Called after an owned daemon finishes its timed drain and exits. */
  onLiveDurationComplete?: () => void;
  /** Called if the owned daemon refuses its configured duration during startup. */
  onLiveDurationRefused?: () => void;
  /**
   * The packaged app this daemon belongs to. The daemon cannot work this out for itself (a utility
   * process runs a helper binary), and the `mctl` command shim needs the app's own binary.
   */
  app?: { executable: string; appRoot: string };
}

/**
 * Adopt a running daemon, or spawn + supervise our own. The spawned daemon is
 * restarted with capped backoff if it exits unexpectedly, and torn down on
 * `stop()`. Its env carries the resolved login-shell PATH (so it can find
 * tmux/wezterm/git) and MISSION_WEB_DIR.
 */
export async function startDaemon(opts: StartDaemonOptions): Promise<DaemonController> {
  const compatibility = await daemonCompatibility();
  if (opts.requireFresh && (compatibility !== "unreachable" || await migrationPortOccupied(PORT))) throw new Error("A previous daemon is still running. Stop it, then reopen the personal app.");
  if (compatibility === "compatible") {
    return { adopted: true, stop: async () => {} };
  }
  if (compatibility === "incompatible") {
    throw new Error(
      "A running Mission Control daemon is from an older build. Stop it before opening this version.",
    );
  }

  // Electron requires string values and these launch-specific settings must not be inherited.
  const env = executableChildEnv(process.env, ["MISSION_VOICE_DESKTOP_VERIFIER", "MISSION_APP_EXECUTABLE", "MISSION_APP_ROOT"]);
  env.MISSION_WEB_DIR = opts.webDir;
  if (opts.voiceVerifier) env.MISSION_VOICE_DESKTOP_VERIFIER = "1";
  if (opts.app) {
    env.MISSION_APP_EXECUTABLE = opts.app.executable;
    env.MISSION_APP_ROOT = opts.app.appRoot;
  }
  const controller = superviseUtilityProcess({
    entry: opts.serverEntry,
    serviceName: "mission-control-daemon",
    logPath: opts.logPath,
    env,
    stopOnExit: [
      { code: DAEMON_LIVE_DURATION_EXIT_CODE, onExit: () => opts.onLiveDurationComplete?.() },
      { code: DAEMON_LIVE_DURATION_REFUSED_EXIT_CODE, onExit: () => opts.onLiveDurationRefused?.() },
    ],
    // A Report click is armed in the shell over IPC and consumed here over the private
    // utility-process port. A loopback caller has access to neither side of that handoff.
    onSpawn: (child) => {
      if (opts.voiceVerifier) serveDesktopVoiceVerifier(child, opts.voiceVerifier);
      serveProductIssueAuthorization(child);
      serveSessionControlAuthorization(child);
    },
  });
  return {
    adopted: false,
    stop: () => controller.stop(),
  };
}
