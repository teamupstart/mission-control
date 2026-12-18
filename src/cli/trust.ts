import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import type { DaemonEnv } from "../mod/daemon-link.ts";
import { daemonCall, DaemonAnswerError, type DaemonFetchInit } from "./daemon-call.ts";
import { repoAllowlisted } from "../shared/allowlist.ts";
import type { Exec } from "./claude-cli.ts";

/**
 * Repository trust for workflow delivery, as `mctl setup` and `mctl trust` grant it.
 *
 * A workflow that delivers (pushes a branch, opens a pull request) refuses to launch until two
 * things hold: Live delivery is on for the machine, and the repository is in the Workflows
 * allowlist (`src/shared/workflow.ts`, the `workflow-live-delivery` and `workflow-repo-trust`
 * fixes). The dashboard grants both from Settings; this module grants them from the command line
 * through the daemon, which applies each change to the policy as it stands, so the dashboard shows
 * the result and auto-trust and the CLI never overwrite each other.
 *
 * `mission_settings` keeps both settings with the operator, but `mctl` runs with whatever daemon
 * credential its environment holds: a shell that can read the operator's token can change trust.
 */

/** What these calls need from a fetch: both the global one and the setup steps' narrowed one fit. */
export type TrustFetch = (
  url: string,
  init: DaemonFetchInit,
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface TrustDeps {
  env: DaemonEnv & Readonly<Record<string, string | undefined>>;
  fetch: TrustFetch;
  exec: Exec;
}

/** The slice of the workflow policy this module reads. */
const WorkflowTrustSchema = z.object({
  liveEnabled: z.boolean(),
  repoAllowlist: z.array(z.string()),
  /** Absent from a daemon older than auto-trust, which never trusts a repository on its own. */
  autoTrustRepos: z.boolean().optional(),
});
export type WorkflowTrust = z.infer<typeof WorkflowTrustSchema>;

/** The daemon's answer to one grant or revoke: the policy after the change, and what the change moved. */
const TrustChangeAnswerSchema = WorkflowTrustSchema.extend({ liveChanged: z.boolean(), repoChanged: z.boolean(), liveFirstSet: z.boolean().optional() });

const CONFIG_PATH = "/api/workflows/config";
const TRUST_PATH = "/api/workflows/trust";
const CALL_TIMEOUT_MS = 5000;

/** The daemon answered, with this status. A request it does not understand is 400. */
class DaemonStatusError extends DaemonAnswerError {
  constructor(readonly status: number) {
    super(`the daemon answered HTTP ${status}`);
  }
}

async function answer<T extends z.ZodType>(response: Awaited<ReturnType<TrustFetch>>, schema: T): Promise<z.infer<T>> {
  if (!response.ok) throw new DaemonStatusError(response.status);
  const parsed = schema.safeParse(await response.json());
  if (!parsed.success) throw new DaemonAnswerError("the daemon returned a workflow configuration this mctl does not understand");
  return parsed.data;
}

export async function readWorkflowTrust(deps: TrustDeps): Promise<WorkflowTrust> {
  return answer(await daemonCall({ env: deps.env, fetch: deps.fetch, path: CONFIG_PATH, timeoutMs: CALL_TIMEOUT_MS }), WorkflowTrustSchema);
}

async function changeTrust(deps: TrustDeps, body: { op: "grant"; repo: string; enableLive: boolean; firstSetup?: boolean } | { op: "revoke"; repo: string } | { op: "enable-live" }) {
  const response = await daemonCall({ env: deps.env, fetch: deps.fetch, path: TRUST_PATH, method: "POST", body, timeoutMs: CALL_TIMEOUT_MS });
  return answer(response, TrustChangeAnswerSchema);
}

/**
 * The repository a path belongs to, or null outside one. The allowlist names a project and not one
 * checkout of it, so a linked worktree resolves to the main working tree. Git's own list of working
 * trees names that path, which stays right when the git directory lives elsewhere (`--separate-git-dir`),
 * where the parent of a directory called `.git` would be some unrelated folder.
 */
/** Room for `git ls-tree` of a top level with tens of thousands of long names. */
const TREE_LISTING_MAX_BYTES = 64 * 1024 * 1024;

const isFile = (path: string): boolean => {
  try { return lstatSync(path).isFile(); } catch { return false; }
};

/** The environment git runs in: the caller's, without the variables that relocate a repository (`GIT_DIR`, `GIT_WORK_TREE`, ...), so the path named is the path resolved. */
function gitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
}

export async function resolveRepoRoot(exec: Exec, path: string): Promise<string | null> {
  const env = gitEnv();
  const top = await exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd: path, timeoutMs: 10_000, env });
  const toplevel = top.code === 0 ? top.stdout.trim() : "";
  // A bare repository has no working tree to trust.
  if (!toplevel) return null;
  // Only a linked worktree needs mapping to its main tree. `git worktree list` derives the main tree
  // from the git directory's location, which is wrong when that directory lives apart from the checkout.
  const dirs = await exec("git", ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], { cwd: path, timeoutMs: 10_000, env });
  const [gitDir, commonDir] = dirs.code === 0 ? dirs.stdout.trim().split("\n") : [];
  if (!gitDir || gitDir === commonDir) return toplevel;
  const listed = await exec("git", ["worktree", "list", "--porcelain"], { cwd: path, timeoutMs: 10_000, env });
  if (listed.code !== 0) return toplevel;
  const [first] = listed.stdout.split(/\n\s*\n/);
  const main = first?.split("\n").find((line) => line.startsWith("worktree "))?.slice("worktree ".length).trim();
  if (!main || first?.split("\n").includes("bare")) return toplevel;
  // Git derives the main tree from the git directory's location, so for a repository whose git directory
  // lives apart from its checkout it can name an unrelated parent. Judge the candidate from the candidate
  // itself, never from this worktree's files (a linked branch may hold files the main tree lacks): it must
  // be its own checkout root, share this git directory, and hold something its own HEAD tracks at the top
  // level. Only the top level is listed, so the output stays small however many files the repository tracks.
  const opts = { cwd: main, timeoutMs: 10_000, env };
  const [candTop, candCommon, headTree] = await Promise.all([
    exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], opts),
    exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], opts),
    // Top-level entries only, with room for a flat repository of many long names (the default buffer is 1 MiB).
    exec("git", ["ls-tree", "-z", "HEAD"], { ...opts, maxBuffer: TREE_LISTING_MAX_BYTES }),
  ]);
  // A file the candidate's own HEAD tracks must be there as a file: a directory of the same name proves nothing.
  const tracked = headTree.code === 0
    ? headTree.stdout.split("\0").flatMap((entry) => (/^\d+ blob [0-9a-f]+\t/.test(entry) ? [entry.slice(entry.indexOf("\t") + 1)] : []))
    : [];
  const genuine =
    candTop.code === 0 && candTop.stdout.trim() === main &&
    candCommon.code === 0 && candCommon.stdout.trim() === commonDir &&
    tracked.some((name) => isFile(resolve(main, name)));
  return genuine ? main : toplevel;
}

/** `path` resolved against `base` and then to its repository, so a relative argument and a subdirectory both work. */
export const repoRootOf = (exec: Exec, path: string, base: string): Promise<string | null> => resolveRepoRoot(exec, resolve(base, path));

export interface TrustChange {
  /** What changed, one phrase each; empty when the repository was already trusted. */
  changes: string[];
  /** The repository's own allowlist entry was added by this call. */
  repoChanged: boolean;
  /** This call was the first time Live delivery was set on this install, and it was turned on. */
  liveFirstSet: boolean;
  trust: WorkflowTrust;
}

export interface GrantOptions {
  /**
   * Also turn Live delivery on for the machine. Off for `mctl setup`: Live delivery is an operator's
   * machine-wide choice, and rerunning setup to repair a plugin must not undo an opt-out. An
   * explicit `mctl trust grant` turns it on.
   */
  enableLive: boolean;
  /**
   * `mctl setup`'s first-run rule: the daemon turns Live delivery on only when the operator has
   * never set it, and records that it is set either way, so a later rerun leaves the choice alone.
   * Independent of `enableLive`, which is the explicit "turn it on now".
   */
  firstSetup?: boolean;
}

/**
 * Adds `repoRoot` to the Workflows allowlist, and turns Live delivery on when `enableLive` says so,
 * touching only what is missing. The daemon applies the change to its current policy.
 */
export async function grantWorkflowTrust(deps: TrustDeps, repoRoot: string, options: GrantOptions): Promise<TrustChange> {
  let result: Awaited<ReturnType<typeof changeTrust>>;
  try {
    result = await changeTrust(deps, { op: "grant", repo: repoRoot, enableLive: options.enableLive, ...(options.firstSetup && { firstSetup: true }) });
  } catch (error) {
    // A daemon older than the marker rejects `firstSetup` before it applies anything. Trusting the
    // repository must not depend on it, so ask again for the repository alone: Live delivery stays
    // as that daemon has it, which is the behaviour setup had before the marker.
    if (!options.firstSetup || !(error instanceof DaemonStatusError) || error.status !== 400) throw error;
    result = await changeTrust(deps, { op: "grant", repo: repoRoot, enableLive: options.enableLive });
  }
  // Never claim a grant the daemon's own answer does not hold.
  if (!repoAllowlisted(repoRoot, repoRoot, result.repoAllowlist) || ((options.enableLive || result.liveFirstSet === true) && !result.liveEnabled)) {
    throw new DaemonAnswerError(`the daemon did not keep the grant for ${repoRoot}; run the command again`);
  }
  const changes: string[] = [];
  if (result.liveFirstSet) changes.push("turned Live delivery on (first setup)");
  else if (result.liveChanged) changes.push("turned Live delivery on");
  if (result.repoChanged) changes.push(`trusted ${repoRoot} for workflows`);
  return { changes, repoChanged: result.repoChanged, liveFirstSet: result.liveFirstSet === true, trust: result };
}

export interface TrustRevoke {
  removed: boolean;
  /** True when a broader entry still covers the repository after its own entry was removed. */
  stillCovered: boolean;
  trust: WorkflowTrust;
}

/** Removes `repoRoot`'s own allowlist entry. Live delivery stays on: it is a machine-wide switch. */
export async function revokeWorkflowTrust(deps: TrustDeps, repoRoot: string): Promise<TrustRevoke> {
  const result = await changeTrust(deps, { op: "revoke", repo: repoRoot });
  return { removed: result.repoChanged, stillCovered: repoAllowlisted(repoRoot, repoRoot, result.repoAllowlist), trust: result };
}
