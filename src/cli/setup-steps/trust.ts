import { resolveDeps } from "./context.ts";
import { grantWorkflowTrust, resolveRepoRoot } from "../trust.ts";
import type { SetupStepOptions, SetupStepResult } from "./types.ts";

export const id = "trust" as const;
export const owner = "P14" as const;
export const implemented = true;

/**
 * Trusts the repository setup was run from, so a task dispatched there is not refused for a
 * missing grant: this repository (and its worktrees) goes in the Workflows allowlist. Live delivery
 * is the operator's machine-wide choice: the first setup on an install turns it on and records that it
 * is set (`firstSetup`, decided by the daemon's marker), and every later run leaves it as the operator
 * has it, so rerunning setup to repair a plugin never undoes an opt-out. When it is off the step says
 * so, and `mctl trust grant` turns it on.
 * Foreman, Inspector and shipping keep their own grants.
 *
 * Without a `cwd` (the desktop app runs steps from the daemon) or outside a repository there is
 * nothing to trust, which is a skip and never a failure: `mctl trust grant <path>` does it later.
 */
export async function run(options: SetupStepOptions): Promise<SetupStepResult> {
  if (!options.cwd) return { id, status: "skipped", message: "no repository to trust from here; run `mctl trust grant <path>`" };
  const deps = resolveDeps(options.deps);
  const repoRoot = await resolveRepoRoot(deps.exec, options.cwd);
  if (!repoRoot) {
    return { id, status: "skipped", message: `${options.cwd} is not in a git repository; run \`mctl setup\` from one, or \`mctl trust grant <path>\`` };
  }
  try {
    // The daemon's own state directory decides which token and port apply, as the flag step does.
    const env = { ...deps.env, MISSION_HOME: deps.stateDir };
    const { changes, repoChanged, liveFirstSet, trust } = await grantWorkflowTrust({ env, fetch: deps.fetch, exec: deps.exec }, repoRoot, { enableLive: false, firstSetup: true });
    const trusted = [...changes, ...(repoChanged ? [] : [`${repoRoot} is already trusted for workflows`])].join(" and ");
    // This run turning it on says so in `trusted`; otherwise report where it stands.
    const live = trust.liveEnabled
      ? (liveFirstSet ? "" : "; Live delivery is on")
      : "; Live delivery is off, as you set it, so workflows that deliver are still refused (run `mctl trust grant` to turn it on)";
    return { id, status: "ok", message: trusted + live };
  } catch (error) {
    return { id, status: "failed", message: `could not trust ${repoRoot} for workflows: ${error instanceof Error ? error.message : String(error)}` };
  }
}
