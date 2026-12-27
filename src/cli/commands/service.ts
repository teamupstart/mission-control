import { removalFailure } from "../../../scripts/launchd-service.mjs";
import { setFlag } from "../setup-steps/flag.ts";
import { resolveDeps } from "../setup-steps/context.ts";
import { HEADLESS_MODE_FLAG_ID } from "../../shared/feature-flag-registry.ts";
import { FeatureFlagsConfigSchema, resolveFeatureFlag } from "../../shared/feature-flags.ts";
import { daemonCall } from "../daemon-call.ts";
import type { ServiceEnv } from "../../main/background-service.ts";
import {
  startupNotice, SERVICE_CONSENT, serviceTargetProblem, serviceStateDir, removalPending, daemonAnswers, replacementReady, serviceChangeLock, serviceHome, withInstalledEndpoint, installBackgroundService, readServiceStatus, restartBackgroundService, uninstallBackgroundService,
} from "../../main/background-service.ts";
import type { FlagSpec } from "../args.ts";
import type { CommandSpec } from "./types.ts";

// Owner: P13. The per-user launchd service that keeps the daemon and Foreman running with the app closed.

/** The flags `install` accepts: the check below and tab completion both read this list. */
const INSTALL_FLAGS: readonly FlagSpec[] = [{ name: "yes", takesValue: false }, { name: "replace-legacy", takesValue: false }];

const SUBCOMMANDS = ["install", "status", "restart", "uninstall"] as const;

/** The first install may itself supply the daemon. Hold the lock until its flag
 * write is acknowledged, so startup cannot undo that consent mid-install. */
export async function installFromCli(e: ServiceEnv, replaceLegacy: boolean) {
  const home = serviceHome(e);
  let lock: Disposable;
  try { lock = serviceChangeLock(home); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
    return { ok: false as const, message: "Another service change is in progress. Check mctl service status and retry." };
  }
  using _lock = lock;
  const problem = await serviceTargetProblem(e);
  if (problem) return { ok: false as const, message: problem };
  const target = { env: withInstalledEndpoint(e.env, home) };
  if (removalPending(target)) return { ok: false as const, message: "Finish removal with mctl service uninstall before installing again." };
  const before = await readServiceStatus(e);
  const result = await installBackgroundService(e, { replaceLegacy });
  if (!result.ok) return result;
  const env = withInstalledEndpoint(e.env, home);
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      if (await daemonAnswers(500, env)) { ready = true; break; }
      await new Promise(r => setTimeout(r, 500));
    }
    if (!ready) throw new Error("The daemon did not answer.");
    await setFlag(resolveDeps({ env }), HEADLESS_MODE_FLAG_ID, true);
    return result;
  } catch (error) {
    const rollback = before.state === "not-installed" ? await uninstallBackgroundService(e) : null;
    return { ok: false as const, message: "Could not verify Headless mode. " + String(error) +
      (rollback?.ok ? " Removed the new service." : " Check mctl service status.") };
  }
}

export const command: CommandSpec = {
  name: "service",
  summary: "Install, check, restart or remove the background service",
  usage: "mctl service (install [--yes] [--replace-legacy] | status | restart | uninstall)",
  completion: {
    subcommands: SUBCOMMANDS.map((name) => ({
      name,
      summary: "mctl service " + name,
      ...(name === "install" ? { flags: INSTALL_FLAGS } : {}),
    })),
  },
  owner: "P13",
  implemented: true,
  run: async (args, io) => {
    const [sub, ...flags] = args;
    if (!sub || !(SUBCOMMANDS as readonly string[]).includes(sub)) {
      io.stderr("mctl service: expected one of " + SUBCOMMANDS.join(", ") + "\nusage: " + command.usage + "\n");
      return 2;
    }
    const allowed = sub === "install" ? INSTALL_FLAGS.map((f) => "--" + f.name) : [];
    const bad = flags.find((f) => !allowed.includes(f));
    if (bad !== undefined) {
      io.stderr("mctl service " + sub + ": unexpected argument " + bad + "\nusage: " + command.usage + "\n");
      return 2;
    }
    const e = { env: io.env };

    if (sub === "install") {
      // Opt-in with explicit consent: say what will run, and proceed only on --yes.
      // The disclosure is printed whether or not --yes was given: a copied command still shows what it enables.
      io.stdout(SERVICE_CONSENT.map((line) => line + "\n").join(""));
      if (!flags.includes("--yes")) {
        io.stderr("mctl service install: nothing was installed. Re-run with --yes to agree to the above.\n");
        return 1;
      }
      const result = await installFromCli(e, flags.includes("--replace-legacy"));
      if (!result.ok) {
        io.stderr("mctl service install: " + result.message + "\n");
        return 1;
      }
      io.stdout("Installed and started the background service:\n" + result.plists.map((p) => "  " + p + "\n").join(""));
      io.stdout("Check it with `mctl service status`. Remove it with `mctl service uninstall`.\n");
      return 0;
    }

    using _lock = sub === "status" ? null : serviceChangeLock(serviceHome(e));
    const problem = sub === "status" ? null : await serviceTargetProblem(e);
    if (problem) { io.stderr(problem + "\n"); return 1; }
    if (sub === "uninstall") {
      const result = await uninstallBackgroundService({ env: withInstalledEndpoint(e.env, serviceHome(e)) });
      for (const failure of result.failures) io.stderr("mctl service uninstall: " + failure.message + "\n");
      if (!result.ok) {
        io.stderr("mctl service uninstall: some jobs are still loaded and their plists were kept, so run it again or check `mctl service status`\n");
        return 1;
      }
      io.stdout(result.removed.length
        ? "Stopped and removed the background service. Your data, token and logs were left in place.\n"
        : "The background service is not installed.\n");
      return 0;
    }

    if (sub === "restart") {
      const before = await readServiceStatus(e);
      if (before.state === "not-installed" || before.state === "legacy") {
        io.stderr("mctl service restart: the background service is not installed (run `mctl service install --yes`)\n");
        return 1;
      }
      if (before.state === "unverified" || !before.jobs.every(job => job.kind === "owned")) {
        io.stderr("Cannot verify both installed jobs. Check mctl service status.\n");
        return 1;
      }
      const env = withInstalledEndpoint(e.env, serviceHome(e));
      const pid = before.daemon.pid;
      if (pid === null || !await daemonAnswers(1500, env, pid)) {
        io.stderr("Cannot verify Headless mode from the launchd daemon. Check mctl service status.\n");
        return 1;
      }
      const config = await daemonCall({ env, fetch, path: "/api/feature-flags", timeoutMs: 5000 })
        .then(async response => FeatureFlagsConfigSchema.safeParse(response.ok && (await response.json()).config))
        .catch(() => null);
      if (!await daemonAnswers(1500, env, pid) || removalPending({ env }) || !config?.success || !resolveFeatureFlag(HEADLESS_MODE_FLAG_ID, config.data)) {
        io.stderr("Cannot verify that Headless mode is enabled. Open Mission Control and check Headless mode, or run mctl service uninstall.\n");
        return 1;
      }
      const result = await restartBackgroundService(e);
      if (!result.ok) {
        for (const failure of result.failures) io.stderr("mctl service restart: " + failure.label + ": " + failure.message + "\n");
        return 1;
      }
      const previous = { daemon: before.daemon.pid, foreman: before.foreman.pid };
      const deadline = Date.now() + 60_000;
      do {
        if (replacementReady(previous, await readServiceStatus(e))) {
          io.stdout("Restarted the background service.\n");
          return 0;
        }
        await new Promise(resolve => setTimeout(resolve, 500));
      } while (Date.now() < deadline);
      io.stderr("Could not verify both replacement jobs and daemon health. Check mctl service status.\n");
      return 1;
    }

    const status = await readServiceStatus(e);
    for (const job of status.jobs) {
      const word = job.problem ? "unverified: " + job.problem : job.kind === "absent" ? (job.loaded ? "loaded without a plist" : "not installed") : job.kind === "owned" ? (job.loaded ? "loaded" + (job.pid ? " (pid " + job.pid + ")" : "") : "installed, not loaded") : job.kind === "legacy" ? "legacy npm install-service job" : "someone else's plist";
      io.stdout(job.label + ": " + word + "\n");
    }
    const summary: Record<typeof status.state, string> = {
      unverified: "launchd status unverified. Retry mctl service status",
      "not-installed": "not installed",
      legacy: "the legacy `npm run install-service` job is installed; `mctl service install --yes --replace-legacy` replaces it",
      "app-missing": "installed, but the app it runs cannot be found",
      loaded: status.healthy === false ? "loaded, but the launchd daemon does not answer" : "loaded and healthy",
      "not-running": "loaded, but a job has no running process (open Mission Control or run `mctl service install --yes` to enable Headless mode and reload)",
      "installed-not-loaded": "installed but not loaded (open Mission Control or run `mctl service install --yes` to enable Headless mode and reload)",
    };
    io.stdout("service: " + summary[status.state] + "\n");
    const state = serviceStateDir({ env: withInstalledEndpoint(e.env, serviceHome(e)) });
    const notice = status.state === "not-installed" && startupNotice(state);
    if (notice) io.stdout(notice + "\n");
    const failure = removalFailure(state);
    if (failure) {
      io.stderr("Service removal failed: " + failure + ". Retry mctl service uninstall.\n");
      return 1;
    }
    return status.state === "loaded" && status.healthy !== false ? 0 : status.state === "not-installed" ? 3 : 1;
  },
};
