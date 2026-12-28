import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

// Background Git and workflow checks yield CPU to local voice inference with PRIO_DARWIN_BG.
// Managed SDK sessions use a utility clamp because their first tool and hooks can stall under
// that background policy. Both modes exec the target in place, preserving the recorded PID.
//
// Like `process-lifetime.ts` and `executable-environment.ts`, this module stays a pure leaf:
// Node builtins only, so both the daemon and isolated bundles (such as `repository-mcp`) can
// import it without pulling in server state or credentials.

/** Fixed macOS taskpolicy utility path. Never searched on PATH. */
export const MACOS_TASKPOLICY_PATH = "/usr/sbin/taskpolicy" as const;

/** Environment kill-switch to opt out of macOS background QoS wrapping for troubleshooting. */
export const BACKGROUND_QOS_DISABLE_ENV = "MISSION_DISABLE_BACKGROUND_QOS" as const;

const DISABLE_TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const TASKPOLICY_ARGS = {
  background: ["-b", "--"],
  utility: ["-c", "utility", "--"],
} as const;
type QosTier = keyof typeof TASKPOLICY_ARGS;

export interface BackgroundQosLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly wrapped: boolean;
}

export interface BackgroundQosOptions {
  tier?: QosTier;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  searchPath?: string;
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

function isExecutableOnSearchPath(command: string, searchPath: string): boolean {
  if (!command || !searchPath) return false;
  for (const directory of searchPath.split(delimiter)) {
    if (!directory) continue;
    if (isExecutableFile(join(directory, command))) return true;
  }
  return false;
}

function defaultCanExecuteCommand(target: string, searchPath: string): boolean {
  if (isAbsolute(target)) return isExecutableFile(target);
  if (target.includes("/") || target.includes("\\")) return true;
  return isExecutableOnSearchPath(target, searchPath);
}

/**
 * A sandbox can allow a QoS clamp but deny setpriority, or vice versa. Probe the exact
 * launch arguments once per path and tier so either policy can fall back independently.
 */
function probeTaskpolicy(executable: string, tier: QosTier): boolean {
  const key = `${tier}:${executable}`;
  const cached = probeCache.get(key);
  if (cached !== undefined) return cached;
  if (!isExecutableFile(executable)) {
    probeCache.set(key, false);
    return false;
  }
  const probe = spawnSync(executable, [...TASKPOLICY_ARGS[tier], "/usr/bin/true"], {
    stdio: "ignore",
    timeout: 2_000,
    windowsHide: true,
  });
  const ok = !probe.error && probe.status === 0;
  probeCache.set(key, ok);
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
  return options.taskpolicyAvailable?.() ?? probeTaskpolicy(taskpolicyPath, options.tier ?? "background");
}

/**
 * Apply the requested macOS policy, defaulting to background for checks and Git readers.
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
  const searchPath = options.searchPath ?? options.env?.PATH ?? process.env.PATH ?? "";
  const canExecute = options.canExecuteCommand
    ?? (platform === process.platform || options.searchPath !== undefined
      ? (target: string) => defaultCanExecuteCommand(target, searchPath)
      : () => true);
  if (!canExecute(command)) {
    return { command, args, wrapped: false };
  }
  return {
    command: taskpolicyPath,
    args: [...TASKPOLICY_ARGS[options.tier ?? "background"], command, ...args],
    wrapped: true,
  };
}
