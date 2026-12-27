import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { processLifetime } from "./platform/process-lifetime.ts";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { installedEndpoint, recordRemoval, removalMarker, removalFailure } from "../../scripts/launchd-service.mjs";
import { homedir } from "node:os";
import type { Hono } from "hono";
import {
  BACKGROUND_SERVICE_CONSENT, BACKGROUND_SERVICE_ROUTES, BackgroundServiceInstallRequestSchema, type BackgroundServiceRead,
} from "../shared/background-service.ts";
import {
  recordStartupRemoval, startupNotice, replacementReady, installBackgroundService, readServiceStatus, resolveServiceApp, restartBackgroundService, uninstallBackgroundService,
  serviceChangeLock, serviceHome, serviceTargetProblem, supportsLaunchd, removalPending, serviceStateDir, type ServiceEnv,
} from "../main/background-service.ts";
import { resolveFeatureFlag } from "../shared/feature-flags.ts";
import { HEADLESS_MODE_FLAG_ID } from "../shared/feature-flag-registry.ts";
import { beforeFeatureDisable, featureEnabled, onFeatureFlagsChanged } from "./feature-flags/index.ts";
import { parseBody } from "./http-body.ts";
import { trustedLoopbackJsonRequest } from "./loopback.ts";

/**
 * Headless mode gates installation and restart. Status and removal stay available because the
 * person must be able to remove a service after turning the flag off. Installing needs a body that says
 * `consent: true`, so no caller can register a service by accident.
 */
export interface BackgroundServiceRouteDeps extends Omit<ServiceEnv, "env"> {
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Runs work after the response is sent. Restart and uninstall stop the very daemon that is answering when
   * it is the service's own, so they answer first. Tests run it inline.
   */
  defer?: (work: () => Promise<unknown>) => void;
  /** Whether new installs are switched on (the Background service preview). Status, restart and removal never ask. */
  installEnabled?: () => boolean;
}

function detachedRemoval(service: ServiceEnv) {
  return !!service.env.MISSION_APP_ROOT && service.env.MISSION_BACKGROUND_SERVICE === "1" && !service.ld;
}

/** launchctl bootout ends the answering process. The detached helper owns the
 * final print and plist removal even if this daemon has already exited. */
async function removeJobs(service: ServiceEnv) {
  const root = service.env.MISSION_APP_ROOT;
  if (!root || !detachedRemoval(service)) return uninstallBackgroundService(service);
  return new Promise<{ ok: boolean; failures: { label: string; message: string }[] }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, "scripts/launchd-service.mjs"), "--remove-owned"], {
      ...processLifetime.treeRootOptions, stdio: ["ignore", "ignore", "pipe"],
      env: { ...service.env, HOME: serviceHome(service), ELECTRON_RUN_AS_NODE: "1" },
    });
    let message = "";
    child.stderr.on("data", chunk => { message = (message + chunk).slice(-2048); });
    child.once("error", reject);
    child.once("close", code => {
      if (code === 75) {
        reject(Object.assign(new Error("Another service change is in progress."), { code: "ELOCKED" }));
        return;
      }
      resolve({ ok: code === 0, failures: code === 0 ? [] : [
        { label: "service", message: message || "Removal failed. Check mctl service status and retry." },
      ] });
    });
  });
}

export function registerBackgroundServiceRoutes(app: Hono, deps: BackgroundServiceRouteDeps = {}): void {
  const env = deps.env ?? process.env;
  const service: ServiceEnv = { env, ...(deps.home ? { home: deps.home } : { home: env.HOME ?? homedir() }), ...(deps.ld ? { ld: deps.ld } : {}), ...(deps.health ? { health: deps.health } : {}) };
  const home = serviceHome(service);
  const enabled = deps.installEnabled ?? (() => featureEnabled(HEADLESS_MODE_FLAG_ID));
  const managed = !deps.env && !!env.MISSION_APP_ROOT && !!env.MISSION_APP_EXECUTABLE &&
    supportsLaunchd(env);
  const lock = () => managed ? serviceChangeLock(home) : null;
  // The service daemon receives SIGTERM itself. Preserve both old PIDs across
  // its replacement so the new HTTP server cannot confirm a draining Foreman.
  const receipt = join(home, ".mission-service-restart.json");
  const restartSchema = z.object({ daemon: z.number().nullable(), foreman: z.number().nullable(), deadline: z.number() });
  function restartProgress(status: Awaited<ReturnType<typeof readServiceStatus>>) {
    if (status.state === "not-installed" || status.state === "legacy") return null;
    try {
      const raw = readFileSync(receipt, "utf8");
      const before = restartSchema.parse(JSON.parse(raw));
      if (!replacementReady(before, status)) return Date.now() < before.deadline ? "pending" : "failed";
      using _held = lock();
      if (readFileSync(receipt, "utf8") === raw) rmSync(receipt, { force: true });
      else return "pending";
      return null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" ? null : code === "ELOCKED" ? "pending" : "failed";
    }
  }
  const defer = deps.defer ?? ((work) => { setTimeout(() => void work().catch(() => undefined), 200); });
  // Restart and removal answer before they run, so a launchctl refusal cannot be in their response. It is kept
  // here, logged, and shown by the next read until another action starts.
  let lastFailure: string | null = null;
  let pending: "restart" | "uninstall" | null = null;
  let installing = false;
  let removalRequired = false;
  const accepted = () => managed && removalPending(service);
  const stateDir = serviceStateDir(service);
  let failedRemoval = false;
  const lifecycle = (operation: "restart" | "uninstall", run: () => Promise<{ ok: boolean; failures: ReadonlyArray<{ label: string; message: string }> }>) => {
    lastFailure = null;
    // Set before the response goes out, so a poll that arrives before the work starts already sees it.
    pending = operation === "uninstall" ? "uninstall" : "restart";
    const work = async () => {
      try {
        // Only one process may own the lock. The detached worker takes it
        // before inspecting jobs and keeps it after this daemon exits.
        using _held = operation === "uninstall" && detachedRemoval(service) ? null : lock();
        const result = await run();
        if (!result.ok) lastFailure = result.failures.map((f) => `${f.label}: ${f.message}`).join("; ") || `${operation} failed`;
      } catch (error) {
        if (managed && (error as NodeJS.ErrnoException).code === "ELOCKED" && operation === "uninstall" && (accepted() || !enabled())) {
          setTimeout(() => void work(), 500).unref();
          return;
        } else lastFailure = error instanceof Error ? error.message : String(error);
      }
      failedRemoval = operation === "uninstall" && !!lastFailure;
      pending = null;
      if (removalRequired) reconcile();
      if (lastFailure) console.error(`background service ${operation} failed: ${lastFailure}`);
    };
    defer(work);
  };

  function reconcile() {
    if (!accepted() && enabled()) return;
    if (pending === "uninstall") return;
    removalRequired = true;
    if (installing || pending) return;
    removalRequired = false;
    // Do not act on another state home's jobs, even under the same login.
    const endpoint = installedEndpoint(home);
    if (endpoint?.stateDir && env.MISSION_HOME && endpoint.stateDir !== env.MISSION_HOME) return;
    lifecycle("uninstall", async () => {
      // Only a startup probe may be superseded by the first CLI install.
      // Its lock covers the flag write as well as registration.
      if (!accepted() && enabled()) return { ok: true, failures: [] };
      const status = await (async () => {
        using _probe = detachedRemoval(service) ? lock() : null;
        const current = await readServiceStatus(service);
        if (current.state !== "unverified" && !accepted()) recordStartupRemoval(service);
        return current;
      })();
      if (status.state === "unverified") {
        return { ok: false, failures: status.jobs.flatMap(job => job.problem ? [{ label: job.label, message: job.problem }] : []) };
      }
      if (status.state === "not-installed" && !accepted()) return { ok: true, failures: [] };
      return removeJobs(service);
    });
  }
  if (managed) {
    beforeFeatureDisable(HEADLESS_MODE_FLAG_ID, () => {
      // Preserve any earlier accepted request, including a late worker failure.
      if (accepted()) return;
      recordRemoval(stateDir);
      return () => rmSync(removalMarker(stateDir), { force: true });
    });
    let previous = enabled();
    onFeatureFlagsChanged(config => {
      const next = deps.installEnabled ? enabled() : resolveFeatureFlag(HEADLESS_MODE_FLAG_ID, config);
      if (previous && !next) {
        reconcile();
      }
      previous = next;
    });
    reconcile();
  }

  const read = async (): Promise<BackgroundServiceRead> => {
    const status = await readServiceStatus(service);
    // A CLI retry can finish while this daemon stays open. Retire its stale
    // error only after both the worker receipt and launchd agree.
    if (failedRemoval && !pending && !accepted() && status.state === "not-installed") {
      failedRemoval = false;
      lastFailure = null;
    }
    const durableFailure = managed ? removalFailure(stateDir) : null;
    const progress = pending ? null : restartProgress(status);
    const app = resolveServiceApp(env);
    const job = (j: typeof status.daemon) => ({ label: j.label, loaded: j.loaded, pid: j.pid });
    return {
      ...(status.state === "not-installed" && { startupNotice: startupNotice(stateDir) }),
      state: status.state, healthy: status.healthy, daemon: job(status.daemon), foreman: job(status.foreman),
      installProblem: app.ok ? null : app.message, lastFailure: lastFailure ?? durableFailure ?? (progress === "failed" ? "Could not verify both replacement jobs and daemon health. Check mctl service status." : null),
      pending: pending ?? (progress === "pending" ? "restart" : null), consent: [...BACKGROUND_SERVICE_CONSENT],
    };
  };

  app.get(BACKGROUND_SERVICE_ROUTES.read, async (c) => c.json(await read()));

  app.post(BACKGROUND_SERVICE_ROUTES.install, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    if (!enabled()) return c.json({ error: "Turn on Headless mode first.", feature: HEADLESS_MODE_FLAG_ID }, 404);
    const parsed = await parseBody(c, BackgroundServiceInstallRequestSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    if (pending || installing || accepted() || !enabled()) return c.json({ error: "Service settings changed. Check status and retry." }, 409);
    installing = true;
    lastFailure = null;
    try {
      using _held = lock();
      const before = await readServiceStatus(service);
      if (before.state === "loaded") {
        const problem = await serviceTargetProblem(service, false);
        if (problem) return c.json({ error: problem }, 409);
        return c.json({ ok: true, already: true });
      }
      const result = await installBackgroundService(service, { replaceLegacy: parsed.data.replaceLegacy === true });
      if (!result.ok) return c.json({ ok: false, reason: result.reason, error: result.message, message: result.message }, result.reason === "launchctl" ? 500 : 409);
      return c.json({ ok: true });
    } catch {
      return c.json({ error: "Could not install the service. Check service status and retry." }, 409);
    } finally {
      installing = false;
      if (removalRequired) reconcile();
    }
  });

  app.post(BACKGROUND_SERVICE_ROUTES.restart, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const status = await readServiceStatus(service);
    if (status.state === "not-installed" || status.state === "legacy") return c.json({ ok: false, error: "The background service is not installed." }, 409);
    if (!enabled()) return c.json({ error: "Turn on Headless mode first." }, 409);
    if (pending || installing) return c.json({ error: "A service change is in progress." }, 409);
    const problem = await serviceTargetProblem(service, false);
    if (problem || accepted()) return c.json({ error: problem ?? "Finish service removal before restarting." }, 409);
    if (restartProgress(status) === "pending") return c.json({ error: "A restart is in progress." }, 409);
    lifecycle("restart", async () => {
      if (!enabled() || accepted()) throw new Error("Headless mode changed before restart.");
      const problem = await serviceTargetProblem(service, false);
      if (problem) throw new Error(problem);
      const before = await readServiceStatus(service);
      if (before.state === "unverified" || !before.jobs.every(job => job.kind === "owned")) {
        throw new Error("Cannot verify both installed jobs. Check mctl service status.");
      }
      const save = (deadline: number) => {
        const temp = receipt + "." + randomUUID();
        writeFileSync(temp, JSON.stringify({ daemon: before.daemon.pid, foreman: before.foreman.pid, deadline }),
          { flag: "wx", mode: 0o600 });
        renameSync(temp, receipt);
      };
      save(Date.now() + 60_000);
      const result = await restartBackgroundService(service);
      // A partial restart can still replace this daemon. Keep both old PIDs and surface failure immediately.
      if (!result.ok) save(0);
      return result;
    });
    return c.json({ ok: true });
  });

  app.post(BACKGROUND_SERVICE_ROUTES.uninstall, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    if (pending === "restart" || installing) return c.json({ error: "A service change is in progress." }, 409);
    if (managed && !accepted()) {
      try { recordRemoval(stateDir); }
      catch { return c.json({ error: "Cannot save the removal request. Check the state directory and retry." }, 500); }
    }
    if (pending === "uninstall") return c.json({ ok: true });
    lifecycle("uninstall", () => removeJobs(service));
    return c.json({ ok: true });
  });
}
