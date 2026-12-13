import { homedir } from "node:os";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { BASE_URL, resolveStateDir } from "@shared/harness-runtime.mjs";
import {
  DAEMON_LABEL, classifyPlist, installService, plistPathFor, restartService, serviceStatus, uninstallService,
  type AppPaths, type InstallResult, type Launchd, type ServiceStatus,
} from "../../scripts/launchd-service.mjs";
import { readFileSync } from "node:fs";
import { daemonBaseUrl } from "../mod/daemon-link.ts";

/**
 * The per-user background service (launchd), as the CLI, the daemon's Settings route and the desktop
 * shell see it. The launchd mechanics live in `scripts/launchd-service.mjs`, which the detached update
 * helper also loads. Nothing here runs unless a person asked: the headless-mode flag never calls it.
 */

export interface ServiceEnv {
  env: Readonly<Record<string, string | undefined>>;
  home?: string;
  /** Tests replace launchctl. */
  ld?: Launchd;
  /** Whether the daemon answers on its port; tests replace it. */
  health?: () => Promise<boolean>;
}

export const serviceHome = (e: ServiceEnv): string => e.home ?? e.env.HOME ?? homedir();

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

/** Whether the daemon answers `/api/health`. With `env`, the port is that environment's `MISSION_PORT`. */
export async function daemonAnswers(timeoutMs = 1500, env?: Readonly<Record<string, string | undefined>>): Promise<boolean> {
  try {
    const base = env ? daemonBaseUrl(env) : BASE_URL;
    const res = await fetch(base + "/api/health", { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

export function readServiceStatus(e: ServiceEnv): Promise<ServiceStatus> {
  return serviceStatus({ home: serviceHome(e), ...(e.ld ? { ld: e.ld } : {}), health: e.health ?? (() => daemonAnswers(1500, e.env)) });
}

export async function installBackgroundService(e: ServiceEnv, options: { replaceLegacy?: boolean } = {}): Promise<InstallResult> {
  const app = resolveServiceApp(e.env);
  if (!app.ok) return { ok: false, reason: "launchctl", message: app.message };
  return installService({ home: serviceHome(e), ...app.app, ...(e.ld ? { ld: e.ld } : {}), ...(options.replaceLegacy ? { replaceLegacy: true } : {}) });
}

export const uninstallBackgroundService = (e: ServiceEnv) => uninstallService({ home: serviceHome(e), ...(e.ld ? { ld: e.ld } : {}) });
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
  /** Restart the jobs in place, for a daemon from another build. */
  restart: () => Promise<void>;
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
export async function attachToService(options: AttachOptions): Promise<{ adopted: true; stop: () => Promise<void> }> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (options.timeoutMs ?? 45_000);
  const log = options.log ?? (() => undefined);
  const controller = { adopted: true as const, stop: async () => {} };
  let first = await options.compatibility();
  if (first === "compatible") return controller;
  try {
    if (first === "incompatible") { log("background service: restarting the daemon from another build"); await options.restart(); }
    else { log("background service: loading the registered service"); await options.load(); }
  } catch (error) {
    log("background service: " + (error instanceof Error ? error.message : String(error)));
  }
  while (Date.now() < deadline) {
    first = await options.compatibility();
    if (first === "compatible") return controller;
    await sleep(500);
  }
  log("background service: the daemon did not answer in time; the window keeps waiting");
  return controller;
}

/** Nothing for the shell to own: the Foreman job belongs to launchd. */
export const attachedForeman = { stop: async () => {} };

/**
 * While the shell is attached, watch for the service being removed (Settings > Turn off, or
 * `mctl service uninstall`). The shell never spawned the processes it attached to, so once the plist is
 * gone and the service's daemon has left, nothing would run: `takeOver` starts the shell's own daemon and
 * Foreman, exactly as an app with no service would. Fires once. Returns a function that stops watching.
 */
export function watchServiceRemoval(options: {
  registered: () => boolean;
  takeOver: () => Promise<void>;
  intervalMs?: number;
  log?: (line: string) => void;
}): () => void {
  let done = false;
  let busy = false;
  const timer = setInterval(() => {
    if (done || busy || options.registered()) return;
    busy = true;
    done = true;
    clearInterval(timer);
    options.log?.("background service removed: the app is starting its own daemon and Foreman");
    void options.takeOver().catch((error: unknown) => options.log?.("takeover failed: " + (error instanceof Error ? error.message : String(error))));
  }, options.intervalMs ?? 2000);
  timer.unref?.();
  return () => { done = true; clearInterval(timer); };
}
