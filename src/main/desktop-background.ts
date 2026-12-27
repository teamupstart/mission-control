import { readOfflineFeatureFlags } from "../server/app-config-reader.ts";
import { resolveFeatureFlag } from "../shared/feature-flags.ts";
import {
  recordStartupRemoval, attachedForeman, attachToService, loadMissingServiceJobs, readServiceStatus, recoverUnavailableService,
  restartBackgroundService, replacementReady, serviceTargetProblem, serviceStateDir, removalPending, serviceChangeLock, serviceHome, serviceRegistered, uninstallBackgroundService,
  watchServiceRemoval, type RecoveryChoice, type ServiceEnv,
} from "./background-service.ts";
import { ownElectronBackgroundStart, type BackgroundStartOwnership } from "./daemon-policy.ts";
import type { DaemonController } from "./daemon.ts";
import type { ForemanController } from "./foreman.ts";
import { featureFlagsAt } from "./headless-mod-stage.ts";
import { HEADLESS_MODE_FLAG_ID } from "../shared/feature-flag-registry.ts";
import { installedEndpoint, removalFailure } from "../../scripts/launchd-service.mjs";

type Ownership = BackgroundStartOwnership<DaemonController, ForemanController>;
interface DesktopOptions {
  service: ServiceEnv;
  baseUrl: string;
  own: (fresh: boolean) => Ownership;
  publish: (owner: Ownership) => void;
  compatibility: () => Promise<"compatible" | "incompatible" | "unreachable">;
  quitting: () => boolean;
  choose: () => Promise<RecoveryChoice>;
  log: (line: string) => void;
}

const pause = () => new Promise(resolve => setTimeout(resolve, 500));

/** Unloaded jobs cannot serve the flag route. Read only the existing committed
 * config, without opening the daemon's writable store or running migrations. */
function offlineHeadlessChoice(service: ServiceEnv, log: DesktopOptions["log"]): boolean | null {
  const endpoint = installedEndpoint(serviceHome(service));
  if (!endpoint?.stateDir || endpoint.stateDir !== serviceStateDir(service)) return null;
  try {
    return resolveFeatureFlag(HEADLESS_MODE_FLAG_ID, readOfflineFeatureFlags(endpoint.stateDir));
  } catch (error) {
    const reason = error instanceof SyntaxError ? "invalid JSON" : error instanceof Error && error.name === "ZodError"
      ? "invalid feature flags" : String(error);
    log("Cannot read offline Headless mode: " + reason);
    return null;
  }
}

/** The desktop keeps one owner across startup, installation and verified removal.
 * Registration records consent, but only a verified enabled flag permits activation. */
export function startDesktopBackground(options: DesktopOptions) {
  const { service, baseUrl, compatibility, quitting, choose, log } = options;
  const home = serviceHome(service);
  const registered = () => serviceRegistered(home);
  const flag = async () => {
    const problem = await serviceTargetProblem(service, false);
    if (problem) { log(problem); return null; }
    const live = (await featureFlagsAt(baseUrl))(HEADLESS_MODE_FLAG_ID);
    if (live !== null || await compatibility() !== "unreachable") return live;
    return offlineHeadlessChoice(service, log);
  };
  const publish = (owner: Ownership) => { options.publish(owner); return owner; };
  const removeLocked = async (automatic = false) => {
    const problem = await serviceTargetProblem(service, false);
    if (problem) throw new Error(problem);
    if (automatic) recordStartupRemoval(service);
    return uninstallBackgroundService(service);
  };
  const remove = async () => {
    using _lock = serviceChangeLock(home);
    return await removeLocked();
  };
  const activate = async (restart: boolean) => {
    const failed = (message: string) => ({ ok: false, failures: [{ label: "service", message }] });
    let before: { daemon: number | null; foreman: number | null };
    {
      using _lock = serviceChangeLock(home);
      const problem = await serviceTargetProblem(service, false);
      if (problem) return failed(problem);
      if (quitting() || !registered() || await flag() !== true || removalPending(service)) {
        return failed("Cannot verify Headless mode. Check Settings or turn off the service.");
      }
      if (!restart) return await loadMissingServiceJobs(service);
      const status = await readServiceStatus(service);
      if (status.state === "unverified" || !status.jobs.every(job => job.kind === "owned")) {
        return failed("Cannot verify both service jobs. Check mctl service status.");
      }
      before = { daemon: status.daemon.pid, foreman: status.foreman.pid };
      const result = await restartBackgroundService(service);
      if (!result.ok) return result;
    }
    // Release the lock so the replacement can reconcile a concurrent disable.
    for (let i = 0; i < 120 && !quitting() && registered() && !removalPending(service); i++) {
      if (replacementReady(before, await readServiceStatus(service)) && await compatibility() === "compatible") {
        return { ok: true, failures: [] };
      }
      await pause();
    }
    return failed("Could not verify both replacement jobs and daemon health. Check mctl service status.");
  };
  const recover = () => recoverUnavailableService({
    choose, restart: () => activate(true), uninstall: remove,
    answered: async () => await compatibility() === "compatible", log,
  }).catch(error => log("background service recovery failed: " + String(error)));

  const serviceProcesses = () => ownElectronBackgroundStart(undefined, async () => {
    const idle = { adopted: true, stop: async () => {} };
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && !quitting() && registered()) {
      const enabled = await flag();
      if (enabled === false || removalPending(service)) {
        try {
          using _lock = serviceChangeLock(home);
          // The CLI can finish a consented install while the first read is in flight.
          if (!removalPending(service) && await flag() !== false) continue;
          const result = await removeLocked(true);
          if (result.ok) return idle;
          for (const failure of result.failures) log(failure.message);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ELOCKED") { log(String(error)); break; }
        }
      } else if (enabled === true) {
        const load = async () => {
          const result = await activate(false);
          if (!result.ok) throw new Error(result.failures.map(f => f.label + ": " + f.message).join("; "));
        };
        const attached = await attachToService({
          compatibility, load, log,
          restart: async () => {
            try {
              const result = await activate(true);
              for (const failure of result.failures) log("background service: " + failure.message);
              return result.ok;
            } catch (error) { log("background service: " + String(error)); return false; }
          },
        });
        if (attached.answered && registered() && !quitting()) {
          await load().catch(error => log("background service: " + String(error)));
        }
        if (!attached.answered && registered() && !quitting()) await recover();
        return attached;
      }
      await pause();
    }
    if (!quitting() && registered()) void recover();
    return idle;
  }, async () => attachedForeman);

  let current: Ownership;
  let stopped = false;
  let stopWatching: (() => void) | undefined;
  // A plist can disappear before bootout finishes. Keep startup pending until
  // both launchd queries succeed under the same lock used for live takeover.
  let attached = false;
  const initial = async (): Promise<Ownership | null> => {
    let nextRecovery = Date.now() + 45_000;
    while (!stopped && !quitting()) {
      if (registered()) { attached = true; return serviceProcesses(); }
      if ((!service.appPath || process.platform !== "darwin") && !service.ld) return options.own(false);
      try {
        using _lock = serviceChangeLock(home);
        const status = await readServiceStatus(service);
        if (status.state === "unverified") throw new Error("Cannot verify both launchd jobs. Retrying.");
        if (registered()) continue;
        if (status.jobs.some(job => job.kind === "owned" || (job.kind === "absent" && job.loaded)) &&
            (removalPending(service) || await flag() === false)) {
          const result = await removeLocked(true);
          if (!result.ok) throw new Error(result.failures.map(f => f.message).join(", "));
          if (status.state === "legacy") continue;
          attached = true;
          return serviceProcesses();
        }
        const legacy = status.state === "legacy" && status.daemon.loaded &&
          status.foreman.kind === "absent" && !status.foreman.loaded && await compatibility() === "compatible";
        if ((legacy || status.jobs.every(job => !job.loaded && job.kind !== "owned")) &&
            !registered() && !stopped && !quitting()) {
          return options.own(false);
        }
      } catch (error) { log("Checking service ownership: " + String(error)); }
      if (!stopped && !quitting() && Date.now() >= nextRecovery) {
        await recover();
        nextRecovery = Date.now() + 45_000;
      }
      await pause();
    }
    return null;
  };
  let reportedFailure: string | null = null;
  const watch = (attached: boolean) => watchServiceRemoval({
    registered, attached, log,
    checkAttached: async () => {
      // A service can exit after acknowledging removal but before starting
      // the worker. The plist may still exist, so its disappearance cannot
      // be the only event that wakes an already-open desktop.
      if (!removalPending(service)) { reportedFailure = null; return; }
      if (await compatibility() !== "unreachable" || quitting()) return;
      const failure = removalFailure(serviceStateDir(service));
      if (failure) {
        if (failure !== reportedFailure) {
          reportedFailure = failure;
          log("Service removal failed: " + failure);
          await recover();
        }
        return;
      }
      const result = await remove();
      if (!result.ok) for (const item of result.failures) log(item.message);
    },
    attach: async () => {
      const stack = await current.ready;
      if (!stack || stack.daemon.adopted || quitting()) return false;
      {
        using _lock = serviceChangeLock(home);
        const problem = await serviceTargetProblem(service, false);
        if (problem) throw new Error(problem);
        if (removalPending(service) || await flag() !== true) return false;
        const status = await readServiceStatus(service);
        if (!status.jobs.every(job => job.kind === "owned" && job.loaded) || quitting()) return false;
        log("background service installed: draining the app daemon before attaching");
        await current.stop();
      }
      if (quitting()) return false;
      current = publish(serviceProcesses());
      await current.ready;
      return true;
    },
    takeOver: async () => {
      if (quitting()) return false;
      using _lock = serviceChangeLock(home);
      const status = await readServiceStatus(service);
      if (status.state !== "not-installed" || await compatibility() !== "unreachable") return false;
      if (registered() || quitting()) return false;
      current = publish(options.own(true));
      try {
        const stack = await current.ready;
        if (!stack || stack.daemon.adopted || !stack.foreman) throw new Error("App ownership was not established");
        for (let i = 0; i < 80 && !quitting(); i++) {
          if (await compatibility() === "compatible") {
            log("background service removed: app daemon is healthy and Foreman started");
            return true;
          }
          await pause();
        }
        throw new Error("The app daemon did not answer. Retrying takeover.");
      } catch (error) {
        await current.stop();
        throw error;
      }
    },
  });
  const ready = initial().then(async owner => {
    if (!owner) return null;
    current = owner;
    if (stopped || quitting()) { await owner.stop(); return null; }
    const stack = await owner.ready;
    if (!stopped && !quitting() && (service.appPath || service.ld || registered())) {
      stopWatching = watch(attached);
    }
    return stack;
  });
  publish({ ready, stop: async () => {
    stopped = true;
    stopWatching?.();
    if (!current) await ready;
    await current?.stop();
  } });
  return () => { stopped = true; stopWatching?.(); };
}
