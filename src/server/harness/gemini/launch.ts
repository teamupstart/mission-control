import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { geminiHookPath } from "../../config.ts";
import { GEMINI_HOOK_EVENTS } from "./hooks.ts";

export interface GeminiLaunchPreparation {
  args: string[];
  env: Record<string, string>;
  /** True when the Gemini hook bridge was found and wired into this launch's settings file. */
  instrumented: boolean;
}

/** Quote one argv word for a POSIX shell command string inside Gemini's hook config. */
function shellWord(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export interface GeminiHookEntry {
  matcher: string;
  hooks: Array<{
    name: string;
    type: "command";
    command: string;
    timeout: number;
  }>;
}

/** Build the Gemini CLI `hooks` object wiring every Mission Control lifecycle event. */
export function buildGeminiHooksConfig(
  bridge: string,
  node = process.execPath,
): Record<string, GeminiHookEntry[]> {
  const hooks: Record<string, GeminiHookEntry[]> = {};
  for (const event of GEMINI_HOOK_EVENTS) {
    const command = [node, bridge, event].map(shellWord).join(" ");
    hooks[event] = [
      {
        matcher: "*",
        hooks: [
          {
            name: `mission-control-${event.toLowerCase()}`,
            type: "command",
            command,
            timeout: 5000,
          },
        ],
      },
    ];
  }
  return hooks;
}

function readExistingDefaults(path: string | undefined): Record<string, unknown> {
  if (!path) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Prepare launch-scoped Gemini CLI hook settings inside the launch's disposable `stateHome`.
 *
 * Uses `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` (the lowest-precedence baseline settings file)
 * rather than mutating `~/.gemini/settings.json` globally or overriding enterprise
 * `GEMINI_CLI_SYSTEM_SETTINGS_PATH`. Preserves any existing system defaults file if one
 * was already configured in `baseEnv`.
 *
 * Degrades cleanly to `{ args: [], env: {}, instrumented: false }` when the hook bridge
 * bundle is absent.
 */
export function prepareGeminiLaunch(
  stateHome: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): GeminiLaunchPreparation {
  const bridge = geminiHookPath();
  if (!existsSync(bridge)) {
    return { args: [], env: {}, instrumented: false };
  }
  const existing = readExistingDefaults(baseEnv.GEMINI_CLI_SYSTEM_DEFAULTS_PATH);
  const existingHooks =
    existing.hooks && typeof existing.hooks === "object" && !Array.isArray(existing.hooks)
      ? (existing.hooks as Record<string, unknown>)
      : {};
  const generated = buildGeminiHooksConfig(bridge);
  const mergedHooks: Record<string, unknown> = { ...existingHooks };
  for (const [event, entries] of Object.entries(generated)) {
    const prior = Array.isArray(existingHooks[event]) ? (existingHooks[event] as unknown[]) : [];
    mergedHooks[event] = [...prior, ...entries];
  }

  const settingsPath = join(stateHome, "gemini-system-defaults.json");
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(
    settingsPath,
    JSON.stringify({ ...existing, hooks: mergedHooks }, null, 2),
    "utf8",
  );
  return {
    args: [],
    env: { GEMINI_CLI_SYSTEM_DEFAULTS_PATH: settingsPath },
    instrumented: true,
  };
}
