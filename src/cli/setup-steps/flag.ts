import { readFile } from "node:fs/promises";
import { daemonBaseUrl, readDaemonToken } from "../../mod/daemon-link.ts";
import { MODV2_KEYS_FLAG_ID, MODV2_LAUNCHER_FLAG_ID } from "../../shared/feature-flag-registry.ts";
import { FeatureFlagsConfigSchema, resolveFeatureFlag, type FeatureFlagsConfig } from "../../shared/feature-flags.ts";
import { DEFAULT_MOD } from "../../shared/mod-plugins.ts";
import { checkDaemon, checkFlag, fetchHealth } from "./checks.ts";
import { resolveDeps, type SetupDeps } from "./context.ts";
import type { SetupStepOptions, SetupStepResult } from "./types.ts";

export const id = "flag" as const;
export const owner = "P14" as const;
export const implemented = true;

/**
 * Turns on the preview flags the chosen mod needs: `headless-mode` always, and for v2 the launcher
 * (`modv2-launcher`), so a new Claude Code session opens on the launcher menu, and the keyboard
 * shortcuts (`modv2-keys`). `--off` turns them all off. With `--mod v1` the v2 flags are left as they
 * are: v1 has no launcher or shortcuts to show.
 */
export async function run(options: SetupStepOptions): Promise<SetupStepResult> {
  const deps = resolveDeps(options.deps);
  const health = await fetchHealth(deps);
  const daemon = checkDaemon(health, deps);
  if (daemon.status === "fail") return { id, status: "failed", message: daemon.message };
  const wanted = !options.off;
  const withLauncher = options.off || (deps.mod ?? DEFAULT_MOD) === "v2";
  const current = checkFlag(health.body);
  try {
    const messages: string[] = [];
    if (wanted && current.status === "ok") messages.push(current.message);
    else {
      await setFlag(deps, "headless-mode", wanted);
      messages.push(`the headless-mode preview flag is ${wanted ? "on" : "off"}`);
      if (deps.runCache) delete deps.runCache.reading;
    }
    if (withLauncher) {
      const config = await readFlags(deps);
      if (resolveFeatureFlag(MODV2_LAUNCHER_FLAG_ID, config) !== wanted) await setFlag(deps, MODV2_LAUNCHER_FLAG_ID, wanted);
      messages.push(`the Claude Code launcher is ${wanted ? "on" : "off"}`);
      if (resolveFeatureFlag(MODV2_KEYS_FLAG_ID, config) !== wanted) await setFlag(deps, MODV2_KEYS_FLAG_ID, wanted);
      messages.push(`the Claude Code keyboard shortcuts are ${wanted ? "on" : "off"}`);
    }
    return { id, status: "ok", message: messages.join("; "), ...(wanted && current.status === "ok" ? { checks: [current] } : {}) };
  } catch (error) {
    return { id, status: "failed", message: `could not change the preview flags (headless-mode, the launcher and the keyboard shortcuts): ${error instanceof Error ? error.message : String(error)}` };
  }
}

export async function token(deps: SetupDeps): Promise<string> {
  return readDaemonToken({ ...deps.env, MISSION_HOME: deps.stateDir }, (path) => readFile(path, "utf8"));
}

export async function readFlags(deps: SetupDeps): Promise<FeatureFlagsConfig> {
  const response = await deps.fetch(`${daemonBaseUrl(deps.env)}/api/feature-flags`, {
    method: "GET", headers: { "x-harness-token": await token(deps) },
    signal: AbortSignal.timeout(5000), redirect: "error",
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return parseConfig(await response.json());
}

export async function setFlag(deps: SetupDeps, flagId: string, enabled: boolean): Promise<void> {
  const response = await deps.fetch(`${daemonBaseUrl(deps.env)}/api/feature-flags`, {
    method: "PUT", headers: { "x-harness-token": await token(deps), "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: flagId, enabled }),
    signal: AbortSignal.timeout(5000), redirect: "error",
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (resolveFeatureFlag(flagId, parseConfig(await response.json())) !== enabled) throw new Error(`daemon did not apply the ${flagId} change`);
}

function parseConfig(payload: unknown): FeatureFlagsConfig {
  const config = (payload as { config?: unknown } | null)?.config;
  if (config === undefined) throw new Error("daemon returned no flag configuration");
  return FeatureFlagsConfigSchema.parse(config);
}
