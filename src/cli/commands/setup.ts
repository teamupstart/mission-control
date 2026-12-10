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
  usage: "mctl setup [--off]",
  owner: "P14",
  implemented: true,
  run: async (args, io) => {
    if (args.length > 1 || (args.length === 1 && args[0] !== "--off")) {
      // Only the flag that asks for the Foreman service gets that explanation; a typo does not.
      const why = args[0] === "--service" ? " (the Foreman service is not available in this build)" : "";
      io.stderr("mctl setup: unexpected argument " + args[0] + why + "\nusage: " + command.usage + "\n");
      return 2;
    }
    // The environment comes from the caller, so the steps see what `mctl` was started with.
    const options: SetupStepOptions = { live: false, off: args.includes("--off"), cwd: io.cwd, deps: { env: io.env, runCache: {} } };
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
