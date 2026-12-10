import { runSetup } from "../setup-steps/run.ts";
import type { DoctorCheck, SetupStepOptions } from "../setup-steps/types.ts";
import type { CommandSpec } from "./types.ts";

// Owner: P14. Runs the setup steps in order; a failed step does not stop the rest.

export function formatCheck(check: DoctorCheck): string {
  const tag = check.status === "ok" ? "ok  " : check.status === "warn" ? "warn" : "FAIL";
  const fix = check.fix ? "\n        fix: " + check.fix : "";
  return "  " + tag + "  " + check.name + ": " + check.message + fix + "\n";
}

export const command: CommandSpec = {
  name: "setup",
  summary: "Install and check headless mode",
  usage: "mctl setup [--off] [--shapers <path> [--caller <name>]]",
  owner: "P14",
  implemented: true,
  run: async (args, io) => {
    // Setup always installs the v2 mod and uninstalls a v1 it finds, so it takes no mod option.
    const parsed = parseSetupArgs(args);
    if (!parsed.ok) {
      io.stderr("mctl setup: " + parsed.message + "\nusage: " + command.usage + "\n");
      return 2;
    }
    const { off, shapers, caller } = parsed;
    // The environment comes from the caller, so the steps see what `mctl` was started with.
    const options: SetupStepOptions = {
      live: false, off, cwd: io.cwd, deps: { env: io.env, runCache: {} },
      ...(shapers === undefined ? {} : { shapers }), ...(caller === undefined ? {} : { caller }),
    };
    const { failed } = await runSetup(options, (line) => {
      if (line.status === "unavailable") {
        io.stdout("- " + line.id + ": " + line.message + "\n");
        return;
      }
      io.stdout((line.status === "ok" ? "ok  " : "FAIL") + "  " + line.id + ": " + line.message + "\n");
      for (const check of line.checks ?? []) io.stdout(formatCheck(check));
    });
    if (failed > 0) {
      io.stderr("mctl setup: " + failed + " step" + (failed === 1 ? "" : "s") + " failed; fix the lines marked FAIL and run it again\n");
      return 1;
    }
    return 0;
  },
};

type SetupArgs = { ok: true; off: boolean; shapers?: string; caller?: string } | { ok: false; message: string };

/**
 * `--off`, `--shapers <path>` and `--caller <name>`, each at most once, as `--name value` or
 * `--name=value`. `--caller` only means something to the shapers step, and `--off` registers
 * nothing, so both pairings are refused rather than ignored.
 */
export function parseSetupArgs(args: readonly string[]): SetupArgs {
  let off = false;
  const values: { shapers?: string; caller?: string } = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--off" && !off) { off = true; continue; }
    const name = arg === "--shapers" || arg.startsWith("--shapers=") ? "shapers" : arg === "--caller" || arg.startsWith("--caller=") ? "caller" : null;
    if (name && values[name] === undefined) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++i];
      if (value === undefined || value.trim() === "" || (!arg.includes("=") && value.startsWith("--"))) return { ok: false, message: `--${name} needs a value` };
      values[name] = value;
      continue;
    }
    // Only the flags people used to pass get an explanation; a typo does not.
    const why = arg === "--service" ? " (the Foreman service is not available in this build)"
      : arg === "--mod" ? " (setup installs the v2 mod only; v1 is retired)" : "";
    return { ok: false, message: "unexpected argument " + arg + why };
  }
  if (off && values.shapers !== undefined) return { ok: false, message: "--off turns setup off and registers no shapers; run them separately" };
  if (values.caller !== undefined && values.shapers === undefined) return { ok: false, message: "--caller is declared for the shapers --shapers registers; pass both" };
  return { ok: true, off, ...values };
}
