import { loadNativeStateLockBinding } from "../server/state-ownership-native.ts";
import { homedir } from "node:os";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { BASE_URL, resolveStateDir } from "@shared/harness-runtime.mjs";
import {
  DAEMON_LABEL, SERVICE_LABELS, launchd, removalMarker, startupRemovalNotice, serviceLockPath, classifyPlist, installService, installedEndpoint, plistExecutable, plistPathFor, restartService, resumeService, serviceStatus, uninstallService,
  type AppPaths, type InstallResult, type Launchd, type ServiceStatus,
} from "../../scripts/launchd-service.mjs";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { daemonBaseUrl } from "../mod/daemon-link.ts";

/**
 * The per-user background service (launchd), as the CLI, the daemon's Settings route and the desktop
 * shell see it. The launchd mechanics live in `scripts/launchd-service.mjs`, which the detached update
 * helper also loads. The Headless mode flag can remove jobs, but only explicit consent can install them.
 */

export interface ServiceEnv {
  env: Readonly<Record<string, string | undefined>>;
  home?: string;
  /** Tests replace launchctl. */
  ld?: Launchd;
  /** The app this process is running from, when it is an installed bundle: a service whose app is gone follows it. */
  appPath?: string;
  /** Whether the daemon answers on its port; tests replace it. */
  health?: () => Promise<boolean>;
}

export const serviceHome = (e: ServiceEnv): string => e.home ?? e.env.HOME ?? homedir();

/** Serialize CLI and Settings changes, including the first boot before a CLI install
 * has enabled Headless mode. A crashed caller releases the kernel lock. */
export function serviceChangeLock(home: string): Disposable {
  const binding = loadNativeStateLockBinding();
  const handle = binding.acquire(serviceLockPath(home), String(process.pid));
  return { [Symbol.dispose]: () => binding.release(handle) };
}

/** The packaged app's binary and root, or why this process cannot say. */
export function resolveServiceApp(
  env: Readonly<Record<string, string | undefined>>,
  executable: string = process.execPath,
  here: string = import.meta.url,
): { ok: true; app: AppPaths } | { ok: false; message: string } {
  const stateDir = resolveStateDir(env, env.HOME ?? homedir());
  let exe = env.MISSION_APP_EXECUTABLE;
  let root = env.MISSION_APP_ROOT;
  if (!exe || !root) {
    // `dist/cli/mctl.mjs` inside the app: two folders up is the app root.
    const script = fileURLToPath(here);
    exe = executable;
    root = dirname(dirname(dirname(script)));
  }
  if (!isAbsolute(exe) || !isAbsolute(root) || !/\.app\/Contents\/MacOS\/[^/]+$/.test(exe)) {
    return { ok: false, message: "only the installed Mission Control app can provide the background service; this is not a packaged app" };
  }
  return { ok: true, app: { executable: exe, appRoot: root, stateDir, env } };
}

/** `env` with the port an installed service runs on, unless the caller named one: a shell opened from Finder has neither. */
export function withServiceEndpoint(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): Readonly<Record<string, string | undefined>> {
  if (env.MISSION_PORT ?? env.FLEET_PORT ?? env.HARNESS_PORT) return env;
  const endpoint = installedEndpoint(home);
  return endpoint?.port ? { ...env, MISSION_PORT: endpoint.port } : env;
}

/** `env` with the installed service's port and state home for whichever of them the caller named under no name. */
export function withInstalledEndpoint(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): Readonly<Record<string, string | undefined>> {
  const withPort = withServiceEndpoint(env, home);
  const stateDir = installedEndpoint(home)?.stateDir;
  return stateDir && !(env.MISSION_HOME ?? env.FLEET_HOME ?? env.HARNESS_HOME) ? { ...withPort, MISSION_HOME: stateDir } : withPort;
}

export const serviceStateDir = (e: ServiceEnv) => resolveStateDir(e.env, serviceHome(e));
export const removalPending = (e: ServiceEnv) => existsSync(removalMarker(serviceStateDir(e)));

const startupMessage = "The background service was removed at startup because Headless mode was off. Schedules and Foreman now require the app to stay open. To restore background work, enable Headless mode and reinstall the service.";

/** Record the reason before bootout can kill the answering daemon. A requested
 * disable or uninstall already has a removal receipt and needs no upgrade notice. */
export function recordStartupRemoval(e: ServiceEnv) {
  const state = serviceStateDir(e);
  if (removalPending(e) || installedEndpoint(serviceHome(e))?.stateDir !== state) return;
  const path = startupRemovalNotice(state);
  if (!existsSync(path)) writeFileSync(path, "headless-off\n", { flag: "wx", mode: 0o600, flush: true });
}

export function startupNotice(state: string) {
  return existsSync(startupRemovalNotice(state)) ? startupMessage : undefined;
}

export function supportsLaunchd(env: ServiceEnv["env"]): boolean {
  return process.platform === "darwin" || !!env.MISSION_LAUNCHCTL_BIN;
}

/** Check each owned job, including a surviving Foreman. Never use a flag from
 * another daemon as authority to change this login's jobs. */
export async function serviceTargetProblem(e: ServiceEnv, inferCliDefaults = true): Promise<string | null> {
  const home = serviceHome(e);
  const env = inferCliDefaults ? withInstalledEndpoint(e.env, home) : e.env;
  for (const label of SERVICE_LABELS) {
    let endpoint = installedEndpoint(home, label);
    if (!endpoint) {
      if (existsSync(plistPathFor(home, label))) continue; // legacy or foreign
      const live = await (e.ld ?? launchd()).print(label);
      if (!live.loaded) continue;
      if (!live.owned || !live.stateDir) return "Cannot verify the state directory or port of " + label;
      endpoint = { stateDir: live.stateDir, port: live.port ?? null };
    }
    const url = daemonBaseUrl(endpoint.port ? { MISSION_PORT: endpoint.port } : {});
    if (endpoint.stateDir !== resolveStateDir(env, home) || url !== daemonBaseUrl(env)) {
      return "The installed service uses a different state directory or port. Check MISSION_HOME and MISSION_PORT.";
    }
  }
  return null;
}

/**
 * Whether the daemon answers `/api/health`. With `env`, the port is that environment's `MISSION_PORT`. With
 * `expectPid`, the answer must come from that process: the app's own daemon on the same port is not the service.
 */
export async function daemonAnswers(
  timeoutMs = 1500,
  env?: Readonly<Record<string, string | undefined>>,
  expectPid?: number | null,
): Promise<boolean> {
  try {
    const base = env ? daemonBaseUrl(env) : BASE_URL;
    const res = await fetch(base + "/api/health", { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    if (expectPid == null) return true;
    const body = (await res.json().catch(() => null)) as { pid?: unknown } | null;
    // The answer has to name the process launchd owns: the app's own daemon on the same port is not the service.
    return typeof body?.pid === "number" && body.pid === expectPid;
  } catch {
    return false;
  }
}

export function readServiceStatus(e: ServiceEnv): Promise<ServiceStatus> {
  return serviceStatus({ home: serviceHome(e), ...(e.ld ? { ld: e.ld } : {}), health: e.health ? (() => e.health!()) : ((pid) => daemonAnswers(1500, withServiceEndpoint(e.env, serviceHome(e)), pid)) });
}

export async function installBackgroundService(e: ServiceEnv, options: { replaceLegacy?: boolean } = {}): Promise<InstallResult> {
  // Re-installing keeps the endpoint the installed jobs already run on for anything this shell does not name.
  const app = resolveServiceApp(withInstalledEndpoint(e.env, serviceHome(e)));
  if (!app.ok) return { ok: false, reason: "launchctl", message: app.message };
  return installService({ home: serviceHome(e), ...app.app, ...(e.ld ? { ld: e.ld } : {}), ...(options.replaceLegacy ? { replaceLegacy: true } : {}) });
}

/**
 * Load an installed job that is not loaded, leaving a running one alone: a healthy daemon is not restarted for a missing Foreman.
 *
 * This is also how a service that an update left stopped heals itself when the installed app opens. When the app the
 * jobs name no longer exists (the app was renamed or moved), they are pointed at this app first, keeping their port and
 * state home. An app is never taken over from a live one: a plist whose app still exists is loaded as it is.
 */
export const loadMissingServiceJobs = (e: ServiceEnv) => {
  const home = serviceHome(e);
  let appPath: string | undefined;
  try {
    const text = readFileSync(plistPathFor(home, DAEMON_LABEL), "utf8");
    const executable = plistExecutable(text);
    if (e.appPath && classifyPlist(text) === "owned" && executable && !existsSync(executable)) appPath = e.appPath;
  } catch { /* nothing installed */ }
  return resumeService({ home, ...(e.ld ? { ld: e.ld } : {}), ...(appPath ? { appPath } : {}) });
};
export const uninstallBackgroundService = (e: ServiceEnv) => uninstallService({ home: serviceHome(e), stateDir: serviceStateDir(e), ...(e.ld ? { ld: e.ld } : {}) });
/** A successful signal says nothing about whether either old process has left. */
export function replacementReady(before: { daemon: number | null; foreman: number | null }, after: ServiceStatus): boolean {
  return after.state === "loaded" && after.healthy === true &&
    after.daemon.pid !== before.daemon && after.foreman.pid !== before.foreman;
}

export const restartBackgroundService = (e: ServiceEnv) => restartService({ home: serviceHome(e), ...(e.ld ? { ld: e.ld } : {}) });

/** True when our daemon plist exists, so the desktop shell attaches instead of owning the processes. */
export function serviceRegistered(home: string): boolean {
  try {
    return classifyPlist(readFileSync(plistPathFor(home, DAEMON_LABEL), "utf8")) === "owned";
  } catch {
    return false;
  }
}

export { BACKGROUND_SERVICE_CONSENT as SERVICE_CONSENT } from "../shared/background-service.ts";

export interface AttachOptions {
  compatibility: () => Promise<"compatible" | "incompatible" | "unreachable">;
  /** Load the jobs when they are installed but not loaded. */
  load: () => Promise<void>;
  /** Return the verified outcome if the caller waits for both replacements.
   * A signal-only caller leaves the ordinary connection wait to this function. */
  restart: () => Promise<void | boolean>;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  log?: (line: string) => void;
}

/**
 * The shell with a registered service: wait for the service's daemon instead of spawning or stopping one.
 * A daemon from another build is restarted through launchd rather than refused. Never throws and never
 * stops anything: when the service does not come up in time the window's own health polling keeps
 * showing the starting screen, and Quit still only quits the UI.
 */
export async function attachToService(options: AttachOptions): Promise<{ adopted: true; answered: boolean; stop: () => Promise<void> }> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (options.timeoutMs ?? 45_000);
  const log = options.log ?? (() => undefined);
  const controller = { adopted: true as const, answered: true, stop: async () => {} };
  let first = await options.compatibility();
  if (first === "compatible") return controller;
  try {
    if (first === "incompatible") {
      log("background service: restarting the daemon from another build");
      const verified = await options.restart();
      if (verified !== undefined) return { ...controller, answered: verified };
    } else { log("background service: loading the registered service"); await options.load(); }
  } catch (error) {
    log("background service: " + (error instanceof Error ? error.message : String(error)));
  }
  while (Date.now() < deadline) {
    first = await options.compatibility();
    if (first === "compatible") return controller;
    await sleep(500);
  }
  log("background service: the daemon did not answer in time; the window keeps waiting");
  return { ...controller, answered: false };
}

/** Nothing for the shell to own: the Foreman job belongs to launchd. */
export const attachedForeman = { stop: async () => {} };

/** Only one ownership change can run at a time. Re-read registration after every
 * await, including failures, so an install or removal during a handoff is observed. */
export function watchServiceRemoval(options: {
  registered: () => boolean;
  attached?: boolean;
  attach?: () => Promise<boolean>;
  checkAttached?: () => Promise<void>;
  takeOver: () => Promise<boolean | void>;
  intervalMs?: number;
  log?: (line: string) => void;
}): () => void {
  let attached = options.attached ?? true;
  let stopped = false;
  let timer: NodeJS.Timeout;
  const check = async () => {
    try {
      const registered = options.registered();
      if (registered === attached) {
        if (attached) await options.checkAttached?.();
        return;
      }
      if (registered) {
        if (options.attach && await options.attach()) attached = true;
      } else {
        options.log?.("background service removed: the app is starting its own daemon and Foreman");
        if (await options.takeOver() !== false) attached = false;
      }
    } catch (error) {
      options.log?.("takeover failed: " + (error instanceof Error ? error.message : String(error)));
      if (!options.attach) stopped = true;
    } finally {
      if (!stopped && (attached || options.attach)) arm();
    }
  };
  const arm = () => { timer = setTimeout(() => void check(), options.intervalMs ?? 2000).unref(); };
  arm();
  return () => { stopped = true; clearTimeout(timer); };
}

export type RecoveryChoice = "restart" | "turn-off" | "wait";

/**
 * The desktop's own way out when a registered service never answers. The Settings controls call the daemon's
 * HTTP routes, which cannot help when that daemon is the thing that is down, so this asks the person (before
 * the dashboard has anything to show) and acts through launchd directly. Turning the service off removes its
 * plist, which the shell's removal watcher turns into the app starting its own processes.
 */
export async function recoverUnavailableService(options: {
  choose: () => Promise<RecoveryChoice>;
  restart: () => Promise<{ ok: boolean; failures?: ReadonlyArray<{ label: string; message: string }> }>;
  uninstall: () => Promise<{ ok: boolean; failures?: ReadonlyArray<{ label: string; message: string }> }>;
  /** Waits for the daemon after a restart and says whether it answered. */
  answered: () => Promise<boolean>;
  log?: (line: string) => void;
}): Promise<"answered" | "turned-off" | "waiting"> {
  const log = options.log ?? (() => undefined);
  for (;;) {
    const choice = await options.choose();
    if (choice === "wait") return "waiting";
    const result = await (choice === "restart" ? options.restart() : options.uninstall());
    for (const failure of result.failures ?? []) log("background service: " + failure.label + ": " + failure.message);
    if (choice === "turn-off") return result.ok ? "turned-off" : "waiting";
    if (result.ok && await options.answered()) return "answered";
  }
}
