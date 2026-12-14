import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { mctlShimPath } from "../../main/mctl-shim.ts";

/** The bundled CLI, relative to the application root. */
const MCTL_SCRIPT = join("dist", "cli", "mctl.mjs");

export interface MctlArgvDeps {
  env: NodeJS.ProcessEnv;
  home: string;
  exists(path: string): boolean;
  /** The Node.js this daemon runs on, which can run the bundled CLI directly. */
  node: string;
  cwd: string;
}

const defaultMctlArgvDeps = (): MctlArgvDeps => ({
  env: process.env,
  home: homedir(),
  exists: existsSync,
  node: process.execPath,
  cwd: process.cwd(),
});

/**
 * How a terminal Mission Control opens runs `mctl`, by absolute path: a herdr tab and the
 * Herdr app's `exec` start programs without the operator's interactive `PATH`.
 *
 * In order: `MISSION_MCTL_BIN` (an override, and what the end-to-end specs point at a fake),
 * the shim `mctl setup` installs, then the bundled CLI under this daemon's application root.
 * Null when none exists, which the caller reports rather than opening a tab that dies.
 */
export function resolveMctlArgv(deps: MctlArgvDeps = defaultMctlArgvDeps()): readonly string[] | null {
  const override = deps.env.MISSION_MCTL_BIN;
  if (override) return [override];
  const shim = mctlShimPath(deps.home);
  if (deps.exists(shim)) return [shim];
  const root = deps.env.MISSION_APP_ROOT || deps.cwd;
  const script = join(root, MCTL_SCRIPT);
  // The Electron executable runs scripts only as Node, which `mctl`'s own shim arranges; a
  // daemon on plain Node can run the script itself.
  if (deps.exists(script) && !deps.env.MISSION_APP_EXECUTABLE) return [deps.node, script];
  return null;
}
