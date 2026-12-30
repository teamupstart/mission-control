import { daemonCall } from "../daemon-call.ts";
import { HEADLESS_MODE_FLAG_ID, ONE_PRESS_SHORTCUTS_FLAG_ID } from "../../shared/feature-flag-registry.ts";
import { FeatureFlagsConfigSchema, resolveFeatureFlag, type FeatureFlagsConfig } from "../../shared/feature-flags.ts";
import { checkDaemon, checkFlag, fetchHealth } from "./checks.ts";
import { resolveDeps, type SetupDeps } from "./context.ts";
import type { SetupStepOptions, SetupStepResult } from "./types.ts";

export const id = "flag" as const;
export const owner = "P14" as const;
export const implemented = true;

/**
 * Turns on the one preview flag every headless feature rides on, `headless-mode`: the launcher menu a
 * new Claude Code session opens on, the keyboard shortcuts and the pane. `--off` turns it off.
 */
export async function run(options: SetupStepOptions): Promise<SetupStepResult> {
  const deps = resolveDeps(options.deps);
  const health = await fetchHealth(deps);
  const daemon = checkDaemon(health, deps);
  if (daemon.status === "fail") return { id, status: "failed", message: daemon.message };
  const wanted = !options.off;
  const current = checkFlag(health.body);
  try {
    const messages: string[] = [];
    if (wanted && current.status === "ok") messages.push(current.message);
    else {
      await setFlag(deps, "headless-mode", wanted);
      messages.push(`the headless-mode preview flag is ${wanted ? "on" : "off"}`);
      if (deps.runCache) delete deps.runCache.reading;
    }
    return { id, status: "ok", message: messages.join("; "), ...(wanted && current.status === "ok" ? { checks: [current] } : {}) };
  } catch (error) {
    return { id, status: "failed", message: `could not change the headless-mode preview flag: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** The daemon's own state directory decides which token and port apply, as every setup step reads them. */
const call = (deps: SetupDeps, method: "GET" | "PUT", body?: unknown) =>
  daemonCall({ env: { ...deps.env, MISSION_HOME: deps.stateDir }, fetch: deps.fetch, path: "/api/feature-flags", method, body, timeoutMs: 5000 });

/**
 * Whether one-press shortcuts are in effect, or null when the daemon did not say: the preview and
 * Headless mode both on, as the daemon answers the mod. Setup never turns the preview on: it is the
 * operator's choice, which the `keys` step and doctor follow.
 */
export async function readOnePress(deps: SetupDeps): Promise<boolean | null> {
  try {
    const response = await call(deps, "GET");
    if (!response.ok) return null;
    const config = parseConfig(await response.json());
    return resolveFeatureFlag(HEADLESS_MODE_FLAG_ID, config) && resolveFeatureFlag(ONE_PRESS_SHORTCUTS_FLAG_ID, config);
  } catch {
    return null;
  }
}

export async function setFlag(deps: SetupDeps, flagId: string, enabled: boolean): Promise<void> {
  const response = await call(deps, "PUT", { kind: "flag", id: flagId, enabled });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (resolveFeatureFlag(flagId, parseConfig(await response.json())) !== enabled) throw new Error(`daemon did not apply the ${flagId} change`);
}

function parseConfig(payload: unknown): FeatureFlagsConfig {
  const config = (payload as { config?: unknown } | null)?.config;
  if (config === undefined) throw new Error("daemon returned no flag configuration");
  return FeatureFlagsConfigSchema.parse(config);
}
