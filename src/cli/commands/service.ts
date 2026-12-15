import {
  SERVICE_CONSENT, installBackgroundService, readServiceStatus, restartBackgroundService, uninstallBackgroundService,
} from "../../main/background-service.ts";
import type { FlagSpec } from "../args.ts";
import type { CommandSpec } from "./types.ts";

// Owner: P13. The per-user launchd service that keeps the daemon and Foreman running with the app closed.

/** The flags `install` accepts: the check below and tab completion both read this list. */
const INSTALL_FLAGS: readonly FlagSpec[] = [{ name: "yes", takesValue: false }, { name: "replace-legacy", takesValue: false }];

const SUBCOMMANDS = ["install", "status", "restart", "uninstall"] as const;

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
      const result = await installBackgroundService(e, { replaceLegacy: flags.includes("--replace-legacy") });
      if (!result.ok) {
        io.stderr("mctl service install: " + result.message + "\n");
        return 1;
      }
      io.stdout("Installed and started the background service:\n" + result.plists.map((p) => "  " + p + "\n").join(""));
      io.stdout("Check it with `mctl service status`. Remove it with `mctl service uninstall`.\n");
      return 0;
    }

    if (sub === "uninstall") {
      const result = await uninstallBackgroundService(e);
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
      const result = await restartBackgroundService(e);
      if (!result.ok) {
        for (const failure of result.failures) io.stderr("mctl service restart: " + failure.label + ": " + failure.message + "\n");
        return 1;
      }
      io.stdout("Restarted the background service.\n");
      return 0;
    }

    const status = await readServiceStatus(e);
    for (const job of status.jobs) {
      const word = job.kind === "absent" ? "not installed" : job.kind === "owned" ? (job.loaded ? "loaded" + (job.pid ? " (pid " + job.pid + ")" : "") : "installed, not loaded") : job.kind === "legacy" ? "legacy npm install-service job" : "someone else's plist";
      io.stdout(job.label + ": " + word + "\n");
    }
    const summary: Record<typeof status.state, string> = {
      "not-installed": "not installed",
      legacy: "the legacy `npm run install-service` job is installed; `mctl service install --yes --replace-legacy` replaces it",
      "app-missing": "installed, but the app it runs cannot be found",
      loaded: status.healthy === false ? "loaded, but the launchd daemon does not answer" : "loaded and healthy",
      "not-running": "loaded, but a job has no running process (if the app runs its own daemon, quit the app or run `mctl service restart`)",
      "installed-not-loaded": "installed but not loaded (run `mctl service restart`)",
    };
    io.stdout("service: " + summary[status.state] + "\n");
    return status.state === "loaded" && status.healthy !== false ? 0 : status.state === "not-installed" ? 3 : 1;
  },
};
