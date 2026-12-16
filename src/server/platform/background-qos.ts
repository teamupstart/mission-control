import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { isAbsolute } from "node:path";

// macOS background QoS launch wrapper (`taskpolicy -b` / `PRIO_DARWIN_BG`).
//
// On Apple Silicon, POSIX `nice +19` still schedules threads onto P-cores and allows background
// agent/build/git children to contend with CPU-bound neural voice inference (`voice-speaker` and
// `voice-listener`). Launching noisy background subprocesses through `/usr/sbin/taskpolicy -b`
// sets `PRIO_DARWIN_BG` and `posix_spawnp(POSIX_SPAWN_SETEXEC)`s the target binary in place,
// preserving the exact PID, kernel birth time, process group, extra file descriptors, and exit
// status while steering CPU-heavy children and their descendants onto E-cores.
//
// Like `process-lifetime.ts` and `executable-environment.ts`, this module stays a pure leaf:
// Node builtins only, so both the daemon and isolated bundles (such as `repository-mcp`) can
// import it without pulling in server state or credentials.

/** Fixed macOS taskpolicy utility path. Never searched on PATH. */
export const MACOS_TASKPOLICY_PATH = "/usr/sbin/taskpolicy" as const;

/** Environment kill-switch to opt out of macOS background QoS wrapping for troubleshooting. */
export const BACKGROUND_QOS_DISABLE_ENV = "MISSION_DISABLE_BACKGROUND_QOS" as const;

const DISABLE_TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

export interface BackgroundQosLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly wrapped: boolean;
}

export interface BackgroundQosOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  taskpolicyPath?: string;
  taskpolicyAvailable?: () => boolean;
  canExecuteCommand?: (command: string) => boolean;
}

const probeCache = new Map<string, boolean>();

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe once per taskpolicy path whether `/usr/sbin/taskpolicy -b` is both present and permitted
 * by the current execution environment. Confined sandboxes (such as seatbelt) can deny
 * `setpriority(PRIO_DARWIN_BG)` with `EPERM`, in which case we fall back cleanly instead of
 * breaking every child launch.
 */
function probeTaskpolicy(executable: string): boolean {
  const cached = probeCache.get(executable);
  if (cached !== undefined) return cached;
  if (!isExecutableFile(executable)) {
    probeCache.set(executable, false);
    return false;
  }
  const probe = spawnSync(executable, ["-b", "--", "/usr/bin/true"], {
    stdio: "ignore",
    timeout: 2_000,
    windowsHide: true,
  });
  const ok = !probe.error && probe.status === 0;
  probeCache.set(executable, ok);
  return ok;
}

/** Clear the cached taskpolicy probe result (for tests). */
export function resetBackgroundQosProbeCache(): void {
  probeCache.clear();
}

/** True when the operator disabled background QoS via `MISSION_DISABLE_BACKGROUND_QOS` (or legacy prefixes). */
export function isBackgroundQosDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[BACKGROUND_QOS_DISABLE_ENV]
    ?? env.FLEET_DISABLE_BACKGROUND_QOS
    ?? env.HARNESS_DISABLE_BACKGROUND_QOS;
  if (raw === undefined) return false;
  return DISABLE_TRUE_VALUES.has(raw.trim().toLowerCase());
}

/** True when background QoS wrapping is active for the given platform, environment, and host capability. */
export function isBackgroundQosAvailable(options: BackgroundQosOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return false;
  const env = options.env ?? process.env;
  if (isBackgroundQosDisabled(env)) return false;
  const taskpolicyPath = options.taskpolicyPath ?? MACOS_TASKPOLICY_PATH;
  return options.taskpolicyAvailable ? options.taskpolicyAvailable() : probeTaskpolicy(taskpolicyPath);
}

/**
 * Wrap a child command with `/usr/sbin/taskpolicy -b --` on macOS when available and not opted out.
 *
 * Returns the original command and arguments unchanged on non-macOS platforms, when disabled via
 * `MISSION_DISABLE_BACKGROUND_QOS`, when `taskpolicy` is absent or disallowed, when already
 * wrapped, or when an absolute target command is not executable on the host (so native `ENOENT`
 * / `EACCES` spawn diagnostics stay intact).
 */
export function applyBackgroundQos(
  command: string,
  args: readonly string[],
  options: BackgroundQosOptions = {},
): BackgroundQosLaunch {
  const platform = options.platform ?? process.platform;
  const taskpolicyPath = options.taskpolicyPath ?? MACOS_TASKPOLICY_PATH;
  if (command === taskpolicyPath || !isBackgroundQosAvailable(options)) {
    return { command, args, wrapped: false };
  }
  const canExecute = options.canExecuteCommand
    ?? (platform === process.platform
      ? (target: string) => !isAbsolute(target) || isExecutableFile(target)
      : () => true);
  if (!canExecute(command)) {
    return { command, args, wrapped: false };
  }
  return {
    command: taskpolicyPath,
    args: ["-b", "--", command, ...args],
    wrapped: true,
  };
}
