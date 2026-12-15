import { homedir } from "node:os";
import { resolve } from "node:path";

import { mctlShimPath } from "../../main/mctl-shim.ts";
import { STATE_DIR } from "../config.ts";
import { executableLocator, probeLoginShellPath, type ResolvedExecutable } from "../executables/locator.ts";
import { run } from "../util/exec.ts";

// The daemon's executable locator rewrites process.env.PATH and puts ~/.local/bin ahead of PATH.
// Use the login shell's ordering for a command selected by the operator.
const STARTUP_PATH = process.env.PATH;

/** Resolve once during Setup. Herdr may have been opened without the login shell's PATH. */
export async function installedMctl(): Promise<ResolvedExecutable | null> {
  const shell = await probeLoginShellPath({ ...process.env, PATH: STARTUP_PATH });
  const env = { ...process.env, PATH: shell.path ?? STARTUP_PATH ?? "" };
  const override = process.env.MISSION_MCTL_BIN;
  if (override) return executableLocator.resolveCommand(override, { env });
  return (await executableLocator.resolveCommand("mctl", { env })) ??
    executableLocator.resolveCommand(mctlShimPath(homedir()), { env });
}

/** Bind the command to the registered daemon, even when Herdr inherits another daemon's environment. */
export function mctlArgv(mctl: ResolvedExecutable, url: string): string[] {
  return [
    "/usr/bin/env",
    "-u", "MISSION_API_TOKEN",
    "-u", "MISSION_API_TOKEN_FILE",
    `MISSION_PORT=${new URL(url).port || "80"}`,
    `MISSION_HOME=${resolve(STATE_DIR)}`,
    `PATH=${mctl.env.PATH ?? ""}`,
    mctl.path,
  ];
}

/** Help is local, so Setup can check compatibility even if the daemon is offline. */
export async function supportsHerdr(mctl: ResolvedExecutable): Promise<boolean> {
  const result = await run(mctl.path, ["herdr", "--help"], { env: mctl.env, timeoutMs: 5_000 });
  // Earlier builds with the command printed its usage to stderr and exited 2 for --help.
  const help = result.code === 0 ? result.stdout : result.code === 2 ? result.stderr : "";
  return /^usage: mctl herdr tree /m.test(help);
}
