import { existsSync } from "node:fs";
import { join } from "node:path";
import { MOD_PLUGIN_NAMES } from "@shared/mod-plugins.ts";
import { HEADLESS_MODE_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { FeatureFlagsConfigSchema, resolveFeatureFlag, type FeatureFlagId } from "@shared/feature-flags.ts";
import { publishedIsCurrent, refuseCheckoutDestination, stageMod, withModLock } from "../server/mod-stage.ts";

/**
 * Phase 16 (spec 7.10a): at app start, with the `headless-mode` flag on, publish the bundled mod
 * to `{stateDir}/mod/` through the same `stageMod` that `mctl setup` uses (a rename, never a copy
 * onto the published path). Staging never installs, and never replaces a published v1 marketplace (setup does that, as part of the migration). When the installed version differs from the
 * staged one, doctor's `mod-current` reports it and `mctl setup` brings it current.
 *
 * The flag lives in the daemon's database, which the shell never opens, so it is read from the daemon's own
 * flag route, `GET /api/feature-flags`. */

export interface StageAtStartPorts {
  /** Whether the flag is on, as the running daemon reports it. */
  flagOn: () => Promise<boolean>;
  /** The built mod folder marketplace shipped in the app, `dist/mod`. */
  source: string;
  /** `{stateDir}/mod`. */
  dest: string;
  stage?: typeof stageMod;
  isCurrent?: typeof publishedIsCurrent;
  log: (line: string) => void;
  /** How many times to read the flag before giving up on a daemon that is not answering yet. Default 5. */
  flagAttempts?: number;
  /** Pause between those reads, in ms. Default 2000. */
  flagRetryDelayMs?: number;
}

/** Reads the flag, trying again after a read that throws (the daemon is still coming up); a reply that says off is final. */
async function readFlagWithRetry(ports: StageAtStartPorts): Promise<boolean> {
  const attempts = ports.flagAttempts ?? 5;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await ports.flagOn();
    } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, ports.flagRetryDelayMs ?? 2000));
    }
  }
}

export type StageAtStartOutcome = "flag-off" | "current" | "staged" | "deferred" | "failed";

export async function stageModAtStart(ports: StageAtStartPorts): Promise<StageAtStartOutcome> {
  try {
    if (!(await readFlagWithRetry(ports))) return "flag-off";
    await refuseCheckoutDestination(ports.dest);
    // The check and the publish are one step under the mod lock `mctl setup` holds while it swaps, so the
    // check sees either the v1 setup restored or the v2 it published, never the gap between them.
    return await withModLock(ports.dest, async (): Promise<StageAtStartOutcome> => {
      // A marketplace that still carries the retired v1 plugin is what an installed v1 loads from, in place.
      // Replacing it here would take v1 away before `mctl setup` has installed v2 (and from any project or
      // local scope install), so the swap waits for setup, which migrates in one run.
      if (existsSync(join(ports.dest, MOD_PLUGIN_NAMES.v1))) {
        ports.log("left the staged v1 mod in place; run `mctl setup` to move to the v2 mod");
        return "deferred";
      }
      if (await (ports.isCurrent ?? publishedIsCurrent)(ports.source, ports.dest)) return "current";
      const staged = await (ports.stage ?? stageMod)({ source: ports.source, dest: ports.dest, locked: true });
      ports.log(`staged the headless-mode mod ${staged.version} at ${staged.dest}`);
      return "staged";
    });
  } catch (error) {
    // Nothing here is worth stopping the app for: the mod is staged again at the next start or by `mctl setup`.
    ports.log(`could not stage the headless-mode mod: ${error instanceof Error ? error.message : String(error)}`);
    return "failed";
  }
}

/** The flag, read from the route that owns flags (`GET /api/feature-flags`), not inferred from another feature's capability. */
export async function headlessFlagOnAt(baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const reply = await fetchImpl(`${baseUrl}/api/feature-flags`, { signal: AbortSignal.timeout(3000) });
  // An error reply or a body that is not a flag configuration is not an answer: it throws, so the start-up retry tries again.
  if (!reply.ok) throw new Error(`the flag route answered HTTP ${reply.status}`);
  const body = await reply.json() as { config?: unknown };
  const config = FeatureFlagsConfigSchema.safeParse(body.config);
  if (!config.success) throw new Error("the flag route did not return a flag configuration");
  return resolveFeatureFlag(HEADLESS_MODE_FLAG_ID, config.data);
}

/**
 * A feature flag as the running daemon resolves it: `true` or `false`, or `null` when the daemon
 * could not be asked. Callers treat `null` as not on, so a preview feature never acts on a guess,
 * and can still say that the flag was unknown rather than off.
 */
export type FeatureFlagAnswer = (flag: FeatureFlagId) => boolean | null;

/**
 * Every feature flag as the running daemon resolves it. A daemon that cannot be reached, does
 * not answer in time, or answers with something other than a flag configuration answers every
 * flag `null`.
 */
export async function featureFlagsAt(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<FeatureFlagAnswer> {
  try {
    const reply = await fetchImpl(`${baseUrl}/api/feature-flags`, { signal: AbortSignal.timeout(3000) });
    if (!reply.ok) return () => null;
    const body: unknown = await reply.json();
    // A reply with no `config` at all is not an answer, even though the schema would default it
    // to every flag off; `{ config: {} }` is one, and resolves every flag to its default.
    if (typeof body !== "object" || body === null || !("config" in body)) return () => null;
    const config = FeatureFlagsConfigSchema.safeParse(body.config);
    if (!config.success) return () => null;
    return (flag) => resolveFeatureFlag(flag, config.data);
  } catch {
    return () => null;
  }
}

export function bundledModSource(appRoot: string): string {
  return join(appRoot, "dist", "mod");
}

/** What app start runs: stage the bundled mod when the running daemon says the flag is on. */
export function stageBundledModAtStart(options: { appRoot: string; stateDir: string; baseUrl: string; log: (line: string) => void; stage?: typeof stageMod }): Promise<StageAtStartOutcome> {
  return stageModAtStart({
    flagOn: () => headlessFlagOnAt(options.baseUrl),
    source: bundledModSource(options.appRoot),
    dest: join(options.stateDir, "mod"),
    log: options.log,
    ...(options.stage ? { stage: options.stage } : {}),
  });
}
