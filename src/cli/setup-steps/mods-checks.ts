import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ClaudeCli } from "../claude-cli.ts";
import { readInstalledMod } from "./checks.ts";
import { SHIPPED_MOD, modPluginId } from "@shared/mod-plugins.ts";
import type { SetupDeps } from "./context.ts";
import { serviceStatus } from "../../../scripts/launchd-service.mjs";
import { daemonAnswers, withServiceEndpoint } from "../../main/background-service.ts";
import type { DoctorCheck } from "./types.ts";

/**
 * The "Mods can load" checks (plan 6.5) and the Foreman LaunchAgent check. Doctor runs them and the
 * desktop app's readiness read reuses the results, so the two cannot disagree. All read only, and
 * none spends a model token. Until a recorded spike answer confirms a documented fact on a machine,
 * a failing check is reported as `warn` and never `fail` (plan 6.3, P14 and the soft spikes).
 */

/**
 * Lets a caller that reads often (the desktop app's readiness read) share one live `mods-can-load` look
 * at the installed mod between reads. `mctl doctor` passes none, so it always asks Claude Code afresh.
 */
export type ModsProbeMemo = (key: string, run: () => Promise<DoctorCheck>) => Promise<DoctorCheck>;

/**
 * A memo that keeps each probe's answer for `ttlMs` and gives every read that arrives while one is in
 * flight that same pending answer, so overlapping reads never start overlapping probes.
 */
export function createModsProbeMemo(ttlMs: number, now: () => number = Date.now): ModsProbeMemo {
  const answers = new Map<string, { at: number; check: DoctorCheck }>();
  const inFlight = new Map<string, Promise<DoctorCheck>>();
  return async (key, run) => {
    const pending = inFlight.get(key);
    if (pending) return pending;
    const kept = answers.get(key);
    if (kept && now() - kept.at < ttlMs) return kept.check;
    const started = run().then((check) => {
      answers.set(key, { at: now(), check });
      return check;
    }).finally(() => { inFlight.delete(key); });
    inFlight.set(key, started);
    return started;
  };
}

export const MODS_CHECK_NAMES = [
  "mods-version", "mods-user-switch", "mods-managed-policy", "mods-sideload-policy",
  "mods-stale-env", "mods-traffic", "mods-can-load",
] as const;

const MODS_FLOOR = [2, 1, 287] as const;
const MODS_RECOMMENDED = [2, 1, 327] as const;
const TRAFFIC_FIXED_IN = [2, 1, 288] as const;

function parseVersion(text: string): number[] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function atLeast(version: number[], floor: readonly number[]): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (version[i]! !== floor[i]!) return version[i]! > floor[i]!;
  }
  return true;
}

/** A settings file: absent (nothing set), present, or present but unreadable or not a JSON object. */
type Settings = { missing: true } | { error: string } | { values: Record<string, unknown> };

function readSettings(path: string): Settings {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { missing: true };
    return { error: `${path} could not be read (${(error as NodeJS.ErrnoException).code ?? "error"})` };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return { values: parsed as Record<string, unknown> };
  } catch {
    // reported below
  }
  return { error: `${path} is not a JSON object` };
}

const valuesOf = (settings: Settings): Record<string, unknown> | null => ("values" in settings ? settings.values : null);

const oneLine = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 240 ? flat.slice(0, 237) + "..." : flat;
};

/** Where managed (policy) settings live; `MISSION_CLAUDE_MANAGED_DIR` replaces it for tests and unusual installs. */
function managedSettingsPath(deps: SetupDeps): string {
  const dir = deps.env.MISSION_CLAUDE_MANAGED_DIR ?? "/Library/Application Support/ClaudeCode";
  return join(dir, "managed-settings.json");
}

const ok = (name: string, message: string): DoctorCheck => ({ name, status: "ok", message });
const warn = (name: string, message: string, fix: string): DoctorCheck => ({ name, status: "warn", message, fix });

export async function checkModsCanLoad(claude: ClaudeCli | null, deps: SetupDeps, listing?: Promise<Awaited<ReturnType<typeof readInstalledMod>>> | null): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const version = claude ? parseVersion(claude.version) : null;

  if (!version) {
    checks.push(warn("mods-version", "cannot be checked without a usable claude", "Fix the claude check first."));
  } else if (!atLeast(version, MODS_FLOOR)) {
    checks.push(warn("mods-version", `claude ${claude!.version} is older than 2.1.287, which mods need`, "Update Claude Code, then run `mctl doctor` again."));
  } else if (!atLeast(version, MODS_RECOMMENDED)) {
    checks.push(warn("mods-version", `claude ${claude!.version} is at least 2.1.287 but older than 2.1.327; mods may not load`, "Update Claude Code."));
  } else {
    checks.push(ok("mods-version", `claude ${claude!.version} supports mods`));
  }

  // Claude reads user settings from CLAUDE_CONFIG_DIR when it is set, else from ~/.claude.
  const configDir = deps.env.CLAUDE_CONFIG_DIR?.trim() || join(deps.home, ".claude");
  const userSettingsFile = join(configDir, "settings.json");
  const user = readSettings(userSettingsFile);
  if ("error" in user) {
    checks.push(warn("mods-user-switch", `cannot tell whether hooks are disabled: ${user.error}`, "Fix or remove that file, then run `mctl doctor` again."));
  } else {
    checks.push(valuesOf(user)?.disableAllHooks === true
      ? warn("mods-user-switch", "disableAllHooks is true in your Claude settings, which also silences Mission Control's hooks", "Remove `disableAllHooks` from " + userSettingsFile + ".")
      : ok("mods-user-switch", "disableAllHooks is not set in your Claude settings"));
  }

  const managedFile = readSettings(managedSettingsPath(deps));
  if ("error" in managedFile) {
    const why = `cannot tell what managed settings allow: ${managedFile.error}`;
    checks.push(warn("mods-managed-policy", why, "Fix the file's permissions or contents, or ask whoever manages this machine."));
    checks.push(warn("mods-sideload-policy", why, "Fix the file's permissions or contents, or ask whoever manages this machine."));
  } else {
    const managed = valuesOf(managedFile);
    const blockers = ["allowManagedModsOnly", "allowManagedHooksOnly", "disableAllHooks"].filter((key) => managed?.[key] === true);
    if (blockers.length > 0) {
      checks.push(warn("mods-managed-policy", `managed settings set ${blockers.join(", ")}`, "Ask whoever manages this machine's Claude policy to allow user mods."));
    } else if (managed && "strictKnownMarketplaces" in managed) {
      checks.push(warn("mods-managed-policy", "managed settings restrict marketplaces with strictKnownMarketplaces", "Ask whoever manages this machine's Claude policy to allow the mission-control marketplace."));
    } else {
      checks.push(ok("mods-managed-policy", "managed settings do not block user mods"));
    }
    checks.push(managed?.disableSideloadFlags === true
      ? warn("mods-sideload-policy", "managed settings set disableSideloadFlags, which also rejects --mcp-config", "Ask whoever manages this machine's Claude policy to allow side-loading.")
      : ok("mods-sideload-policy", "managed settings do not disable side-loading"));
  }

  checks.push(deps.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS
    ? warn("mods-stale-env", "CLAUDE_CODE_ENABLE_FUNCTION_HOOKS is set; it is a stale switch", "Unset CLAUDE_CODE_ENABLE_FUNCTION_HOOKS.")
    : ok("mods-stale-env", "CLAUDE_CODE_ENABLE_FUNCTION_HOOKS is not set"));

  if (!deps.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC) {
    checks.push(ok("mods-traffic", "no traffic switch blocks mods"));
  } else if (!version) {
    // Whether the switch matters depends on the Claude version, which is not known.
    checks.push(warn("mods-traffic", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set and the Claude Code version is unknown, so it cannot be told whether mods still load", "Fix the claude check first, or unset CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC."));
  } else if (!atLeast(version, TRAFFIC_FIXED_IN)) {
    checks.push(warn("mods-traffic", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set on a Claude Code older than 2.1.288, which stops mods loading", "Unset it or update Claude Code."));
  } else {
    checks.push(ok("mods-traffic", "no traffic switch blocks mods"));
  }

  if (!claude) {
    checks.push(warn("mods-can-load", "cannot be checked without a usable claude", "Fix the claude check first."));
  } else {
    // Claude Code has no command that says a plugin's hooks load (`claude plugin test` only runs the
    // plugin's own *.test.ts files). So this reads what can be known: the listing says the mod is enabled
    // and where it was unpacked, and its hooks.json must name modules that exist. A listing or file that
    // cannot be read is an answer too (a warning), never a failure of the whole read.
    const probe = async (): Promise<DoctorCheck> => {
      const reinstall = "Run `mctl setup`, then run `mctl doctor` again.";
      try {
        const listed = (await listing) ?? deps.runCache?.installed ?? (await readInstalledMod(claude, deps));
        if ("error" in listed) return warn("mods-can-load", "cannot tell whether the mod loads: " + oneLine(listed.error), "Check that claude runs, then run `mctl doctor` again.");
        const mod = listed.mod;
        const pluginId = modPluginId(SHIPPED_MOD);
        if (!mod) return warn("mods-can-load", `${pluginId} is not installed, so its hooks cannot load`, reinstall);
        if (!mod.enabled) return warn("mods-can-load", `${pluginId} is disabled at ${mod.scope} scope, so its hooks do not load`, reinstall);
        if (mod.errors.length > 0) return warn("mods-can-load", `${pluginId} failed to load: ${oneLine(mod.errors.join("; "))}`, reinstall);
        if (!mod.installPath) return warn("mods-can-load", `\`claude plugin list\` does not say where ${pluginId} is installed, so its hooks module cannot be found`, "Update Claude Code, then run `mctl doctor` again.");
        const hooksFile = join(mod.installPath, "hooks", "hooks.json");
        let modules: unknown;
        try {
          modules = (JSON.parse(readFileSync(hooksFile, "utf8")) as { modules?: unknown }).modules;
        } catch (error) {
          const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
          return warn("mods-can-load", missing ? `${hooksFile} does not exist, so there is no hooks module to load` : `${hooksFile} could not be read as JSON`, reinstall);
        }
        if (!Array.isArray(modules) || modules.length === 0 || !modules.every((name) => typeof name === "string" && name !== "")) {
          return warn("mods-can-load", `${hooksFile} does not name a hooks module`, reinstall);
        }
        const names = modules as string[];
        const absent = names.filter((name) => !existsSync(resolve(dirname(hooksFile), name)));
        if (absent.length > 0) return warn("mods-can-load", `${hooksFile} names ${absent.join(", ")}, which ${absent.length === 1 ? "does" : "do"} not exist`, reinstall);
        return ok("mods-can-load", `${pluginId} is enabled and its hooks module ${names.join(", ")} exists`);
      } catch (error) {
        return warn("mods-can-load", "cannot tell whether the mod loads: " + oneLine(error instanceof Error ? error.message : String(error)), "Check that claude runs, then run `mctl doctor` again.");
      }
    };
    checks.push(deps.modsProbe ? await deps.modsProbe(claude.path + "@" + claude.version, probe) : await probe());
  }
  return checks;
}

/**
 * The background service (daemon and Foreman as launchd jobs) that keeps headless mode working with the app
 * closed. Optional, so its absence is a `warn`. Installed is not enough: both jobs must be loaded in launchd
 * and the daemon must answer. The check keeps its old name, which the readiness rows and the sub-menu use.
 */
export async function checkForemanLaunchAgent(deps: SetupDeps): Promise<DoctorCheck> {
  const name = "foreman-launch-agent";
  const status = await serviceStatus({
    home: deps.home,
    ...(deps.serviceLaunchd ? { ld: deps.serviceLaunchd } : {}),
    health: deps.serviceHealth ? (() => deps.serviceHealth!()) : ((pid) => daemonAnswers(1500, withServiceEndpoint(deps.env, deps.home), pid)),
  });
  const jobs = `${status.daemon.label} and ${status.foreman.label}`;
  switch (status.state) {
    case "unverified":
      return { ...warn(name, "launchd could not verify the background service", "Retry `mctl service status`."), unverified: true };
    case "not-installed":
      return warn(name, "the background service is not installed, so the daemon and Foreman run only while the app is open", "Optional. Install it in Settings > Setup, or run `mctl service install`.");
    case "legacy":
      return warn(name, "the daemon runs from the legacy `npm run install-service` job, which never runs Foreman", "Replace it with `mctl service install --yes --replace-legacy`.");
    case "app-missing":
      return warn(name, `the background service points at an app that is gone (${status.daemon.executable ?? "unknown"})`, "Reinstall Mission Control, then run `mctl service install --yes`, or run `mctl service uninstall`.");
    case "not-running":
      return warn(name, `the background service is loaded but has no running process (daemon pid ${status.daemon.pid ?? "none"}, Foreman pid ${status.foreman.pid ?? "none"}); the daemon may be held by the app's own`, "Open Mission Control or run `mctl service install --yes` to enable Headless mode and reload.");
    case "installed-not-loaded":
      return warn(name, `the background service is installed but ${jobs} are not all loaded`, "Open Mission Control or run `mctl service install --yes` to enable Headless mode and reload.");
    case "loaded":
      return status.healthy === false
        ? warn(name, "the background service is loaded, but the daemon launchd owns does not answer", "Open Mission Control or run `mctl service install --yes` to enable Headless mode and reload.")
        : ok(name, `the background service is loaded and healthy (daemon pid ${status.daemon.pid ?? "unknown"}, Foreman pid ${status.foreman.pid ?? "unknown"})`);
  }
}
