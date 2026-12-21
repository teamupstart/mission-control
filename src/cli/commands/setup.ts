import type { FlagSpec } from "../args.ts";
import { runSetup } from "../setup-steps/run.ts";
import type { DoctorCheck, SetupPrompt, SetupStepOptions } from "../setup-steps/types.ts";
import { SERVICE_CONSENT, daemonAnswers, installBackgroundService, withInstalledEndpoint } from "../../main/background-service.ts";
import type { CommandSpec } from "./types.ts";

// Owner: P14. Runs the setup steps in order; a failed step does not stop the rest.

export function formatCheck(check: DoctorCheck): string {
  const tag = check.status === "ok" ? "ok  " : check.status === "warn" ? "warn" : "FAIL";
  const fix = check.fix ? "\n        fix: " + check.fix : "";
  return "  " + tag + "  " + check.name + ": " + check.message + fix + "\n";
}

/** The one list of flags `setup` accepts: parsing below and tab completion both read it. */
const FLAGS: readonly FlagSpec[] = [
  { name: "off", takesValue: false },
  { name: "service", takesValue: false },
  { name: "yes", takesValue: false },
  { name: "replace-legacy", takesValue: false },
];

export const command: CommandSpec = {
  name: "setup",
  summary: "Install and check headless mode",
  usage: "mctl setup [--off] [--service --yes [--replace-legacy]]",
  completion: { flags: FLAGS },
  owner: "P14",
  implemented: true,
  run: async (args, io) => {
    // `--off` leaves an installed service running. `--service` is the one opt-in that registers the background
    // service (so a CLI-only machine gets a daemon with no window ever opened); it needs `--yes` after the
    // consent text. The headless-mode flag never registers anything.
    const given = new Set<string>();
    for (const arg of args) {
      const flag = FLAGS.find((f) => "--" + f.name === arg);
      if (flag && !given.has(flag.name)) given.add(flag.name);
      else {
        // Only the flags people used to pass get an explanation; a typo does not.
        const why = arg === "--mod" ? " (setup installs the v2 mod only; v1 is retired)" : "";
        io.stderr("mctl setup: unexpected argument " + arg + why + "\nusage: " + command.usage + "\n");
        return 2;
      }
    }
    const off = given.has("off");
    const service = given.has("service");
    const yes = given.has("yes");
    const replaceLegacy = given.has("replace-legacy");
    if ((yes || replaceLegacy) && !service) {
      io.stderr("mctl setup: --yes and --replace-legacy only go with --service\nusage: " + command.usage + "\n");
      return 2;
    }
    let stepEnv: Readonly<Record<string, string | undefined>> = io.env;
    if (service) {
      if (off) {
        io.stderr("mctl setup: --off and --service cannot be combined\nusage: " + command.usage + "\n");
        return 2;
      }
      // The disclosure is printed whether or not --yes was given: a copied command still shows what it enables.
      io.stdout(SERVICE_CONSENT.map((line) => line + "\n").join(""));
      if (!yes) {
        io.stderr("mctl setup: nothing was installed. Re-run with --service --yes to agree to the above.\n");
        return 1;
      }
      const installed = await installBackgroundService({ env: io.env }, { replaceLegacy });
      if (!installed.ok) {
        io.stderr("mctl setup: " + installed.message + "\n");
        return 1;
      }
      io.stdout("ok    service: installed and started the background service\n");
      // Setup reads the daemon next, so give the service a moment to answer.
      // The endpoint is resolved once, from the plist that was just written, and the steps below use it too.
      stepEnv = withInstalledEndpoint(io.env, io.env.HOME ?? "");
      for (let i = 0; i < 40 && !(await daemonAnswers(500, stepEnv)); i += 1) await new Promise((r) => setTimeout(r, 500));
    }
    // The environment comes from the caller, so the steps see what `mctl` was started with.
    // A step may offer something (the repositories step offers a first clone) only where a person can answer.
    const prompt: SetupPrompt | undefined = !off && io.stdinIsTty && io.ask
      ? {
          ask: io.ask,
          write: io.stderr,
          writeOut: io.stdout,
          progressInPlace: io.stderrIsTty === true,
          ...(io.onInterrupt ? { onInterrupt: io.onInterrupt } : {}),
          ...(io.sleep ? { sleep: io.sleep } : {}),
        }
      : undefined;
    const options: SetupStepOptions = { live: false, off, cwd: io.cwd, ...(prompt ? { prompt } : {}), deps: { env: stepEnv, runCache: {} } };
    const { failed } = await runSetup(options, (line) => {
      if (line.status === "unavailable") {
        io.stdout("- " + line.id + ": " + line.message + "\n");
        return;
      }
      io.stdout((line.status === "ok" ? "ok  " : "FAIL") + "  " + line.id + ": " + line.message + "\n");
      for (const check of line.checks ?? []) io.stdout(formatCheck(check));
    });
    if (off) io.stdout("note: an installed background service keeps running; remove it with `mctl service uninstall`\n");
    if (failed > 0) {
      io.stderr("mctl setup: " + failed + " step" + (failed === 1 ? "" : "s") + " failed; fix the lines marked FAIL and run it again\n");
      return 1;
    }
    return 0;
  },
};
