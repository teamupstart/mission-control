import { realpathSync } from "node:fs";
import { homedir, hostname as osHostname, userInfo } from "node:os";
import { basename, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  COPILOT_ALLOWED_OVERRIDE_ENV_NAMES,
  CopilotDaemonEnvironmentSchema,
  type CopilotAllowedOverrideEnvName,
  type CopilotDaemonEnvironment,
  type CopilotRuntimeOrigin,
  type CopilotStateDirSource,
} from "@shared/copilot-environment.ts";
import { STATE_DIRS } from "@shared/harness-runtime.mjs";
import { HOST, PORT, STATE_DIR } from "../config.ts";
import { servingRuntime } from "../owned-runtime.ts";
import { isDefaultStateHome } from "../state/default-home.ts";
import { SERVICE_VERSION } from "../version.ts";

const HOME_OVERRIDE_ENV_NAMES = ["MISSION_HOME", "FLEET_HOME", "HARNESS_HOME"] as const;
const MAX_HOST_LABEL_CHARS = 64;

/** Injectable system facts for `readCopilotDaemonEnvironment`. */
export interface CopilotDaemonEnvironmentDeps {
  stateDir: () => string;
  env: () => Readonly<Record<string, string | undefined>>;
  homeDir: () => string;
  platform: () => string;
  arch: () => string;
  hostname: () => string;
  username: () => string | null;
  runtimeOrigin: () => CopilotRuntimeOrigin;
  serviceVersion: () => string;
  listenHost: () => string;
  listenPort: () => number;
}

const DEFAULT_DEPS: CopilotDaemonEnvironmentDeps = {
  stateDir: () => STATE_DIR,
  env: () => process.env,
  homeDir: () => homedir(),
  platform: () => process.platform,
  arch: () => process.arch,
  hostname: () => osHostname(),
  username: () => {
    try {
      return userInfo().username;
    } catch {
      return null;
    }
  },
  runtimeOrigin: () => servingRuntime().origin,
  serviceVersion: () => SERVICE_VERSION,
  listenHost: () => HOST,
  listenPort: () => PORT,
};

function stripControlChars(raw: string): string {
  const withoutVt = stripVTControlCharacters(raw);
  let out = "";
  for (let i = 0; i < withoutVt.length; i += 1) {
    const code = withoutVt.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += withoutVt[i]!;
  }
  return out;
}

function sanitizeShortHostname(read: () => string): string | null {
  let raw: string;
  try {
    raw = read();
  } catch {
    return null;
  }
  const cleaned = stripControlChars(raw).trim();
  const shortHost = (cleaned.split(".")[0] ?? "").trim().slice(0, MAX_HOST_LABEL_CHARS);
  return shortHost.length > 0 ? shortHost : null;
}

function sanitizeUsername(read: () => string | null): string | null {
  let raw: string | null;
  try {
    raw = read();
  } catch {
    return null;
  }
  if (typeof raw !== "string") return null;
  const cleaned = stripControlChars(raw).trim().slice(0, MAX_HOST_LABEL_CHARS);
  return cleaned.length > 0 ? cleaned : null;
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Determine how `configuredPath` was selected, matching `envVar("HOME", env)` and
 * `resolveStateDir` precedence (treating empty string as unset).
 */
function resolveConfiguredBy(
  env: Readonly<Record<string, string | undefined>>,
  configuredPath: string,
): CopilotStateDirSource {
  for (const key of HOME_OVERRIDE_ENV_NAMES) {
    const value = env[key];
    if (value !== undefined) {
      if (value.length > 0) return key;
      break;
    }
  }
  return basename(configuredPath) === STATE_DIRS[0] ? "default" : "legacy-default";
}

function activeOverrideNames(
  env: Readonly<Record<string, string | undefined>>,
): CopilotAllowedOverrideEnvName[] {
  const active: CopilotAllowedOverrideEnvName[] = [];
  // Iterate strictly over the static allowlist: never walk Object.keys(env) or echo values.
  for (const name of COPILOT_ALLOWED_OVERRIDE_ENV_NAMES) {
    const value = env[name];
    if (typeof value === "string" && value.trim().length > 0) {
      active.push(name);
    }
  }
  return active;
}

/**
 * Read the daemon's allowlisted state directory and narrow host context for Copilot.
 *
 * Never iterates `process.env`, never spawns subprocesses, and never reads secret files.
 * Fails closed through `CopilotDaemonEnvironmentSchema.parse`.
 */
export function readCopilotDaemonEnvironment(
  overrides: Partial<CopilotDaemonEnvironmentDeps> = {},
): CopilotDaemonEnvironment {
  const deps: CopilotDaemonEnvironmentDeps = { ...DEFAULT_DEPS, ...overrides };
  const env = deps.env();
  const resolvedHome = resolve(deps.homeDir());
  const configuredPath = resolve(deps.stateDir());
  const canonicalPath = safeRealpath(configuredPath);

  return CopilotDaemonEnvironmentSchema.parse({
    daemon: {
      serviceVersion: deps.serviceVersion(),
      runtimeOrigin: deps.runtimeOrigin(),
      listen: {
        host: deps.listenHost(),
        port: deps.listenPort(),
      },
    },
    host: {
      platform: deps.platform(),
      arch: deps.arch(),
      hostname: sanitizeShortHostname(deps.hostname),
      user: sanitizeUsername(deps.username),
      homeDir: resolvedHome,
    },
    stateDir: {
      path: configuredPath,
      canonicalPath,
      configuredBy: resolveConfiguredBy(env, configuredPath),
      isDefaultLocation: isDefaultStateHome(configuredPath, resolvedHome),
    },
    configOverrides: {
      active: activeOverrideNames(env),
    },
    visibility: {
      browserHostVisible: false,
      rawEnvironmentExposed: false,
      secretContentsReadable: false,
    },
  });
}
