import { resolveDeps } from "./context.ts";
import { grantWorkflowTrust, resolveRepoRoot } from "../trust.ts";
import type { SetupStepOptions, SetupStepResult } from "./types.ts";

export const id = "trust" as const;
export const owner = "P14" as const;
export const implemented = true;

/**
 * Trusts the repository setup was run from, so a task dispatched there is not refused for a
 * missing grant. Setup is the operator's own act, so this takes the sane default without asking:
 * Live delivery on, and this repository (and its worktrees) in the Workflows allowlist. Nothing
 * else is granted; Foreman, Inspector and shipping keep their own grants.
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
    const { changes } = await grantWorkflowTrust({ env, fetch: deps.fetch, exec: deps.exec }, repoRoot);
    return { id, status: "ok", message: changes.length > 0 ? changes.join(" and ") : `${repoRoot} is already trusted for workflows` };
  } catch (error) {
    return { id, status: "failed", message: `could not trust ${repoRoot} for workflows: ${error instanceof Error ? error.message : String(error)}` };
  }
}
