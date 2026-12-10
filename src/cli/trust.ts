import { mkdir, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { daemonBaseUrl, type DaemonEnv } from "../mod/daemon-link.ts";
import { daemonCall } from "./daemon-call.ts";
import { repoAllowlisted } from "../shared/allowlist.ts";
import type { Exec } from "./claude-cli.ts";

/**
 * Repository trust for workflow delivery, as `mctl setup` and `mctl trust` grant it.
 *
 * A workflow that delivers (pushes a branch, opens a pull request) refuses to launch until two
 * things hold: Live delivery is on for the machine, and the repository is in the Workflows
 * allowlist (`src/shared/workflow.ts`, the `workflow-live-delivery` and `workflow-repo-trust`
 * fixes). The dashboard grants both from Settings; this module grants them from the command line
 * through the same route, so there is one writer and the dashboard shows the result.
 *
 * Agent sessions cannot reach it: both settings are operator-only for `mission_settings`, and
 * `mctl` runs with the operator's own daemon token.
 */

/** What these calls need from a fetch: both the global one and the setup steps' narrowed one fit. */
export type TrustFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: RequestRedirect },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface TrustDeps {
  env: DaemonEnv & Readonly<Record<string, string | undefined>>;
  fetch: TrustFetch;
  exec: Exec;
}

/** The slice of the workflow policy this module reads and writes. */
const WorkflowTrustSchema = z.object({
  liveEnabled: z.boolean(),
  repoAllowlist: z.array(z.string()),
  /** Absent from a daemon older than auto-trust, which never trusts a repository on its own. */
  autoTrustRepos: z.boolean().optional(),
});
export type WorkflowTrust = z.infer<typeof WorkflowTrustSchema>;

const CONFIG_PATH = "/api/workflows/config";
const CALL_TIMEOUT_MS = 5000;

async function callConfig(deps: TrustDeps, method: "GET" | "PATCH", body?: Partial<WorkflowTrust>): Promise<WorkflowTrust> {
  const response = await daemonCall({ env: deps.env, fetch: deps.fetch, path: CONFIG_PATH, method, body, timeoutMs: CALL_TIMEOUT_MS });
  if (!response.ok) throw new Error(`the daemon answered HTTP ${response.status}`);
  const parsed = WorkflowTrustSchema.safeParse(await response.json());
  if (!parsed.success) throw new Error("the daemon returned a workflow configuration this mctl does not understand");
  return parsed.data;
}

const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 40;

/**
 * Runs `work` while this machine holds the lock for the daemon `deps` talks to. The allowlist is
 * written as a whole list, so two `mctl` runs that each read it, add their own repository and write
 * it back would keep only the later write, and the earlier run would still say it trusted its
 * repository. The lock makes the second run read after the first has written. It is a directory
 * made in the temp folder and named for the daemon's address, so it covers every `mctl` on the machine.
 */
async function withTrustLock<T>(deps: TrustDeps, work: () => Promise<T>): Promise<T> {
  const lock = join(tmpdir(), "mctl-trust-" + daemonBaseUrl(deps.env).replace(/[^A-Za-z0-9]+/g, "-") + ".lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // A run killed while holding the lock leaves it behind; one this old is not running.
      const age = await stat(lock).then((info) => Date.now() - info.mtimeMs, () => 0);
      if (age > LOCK_STALE_MS) await rmdir(lock).catch(() => undefined);
      else if (Date.now() > deadline) throw new Error("another mctl is changing the trusted repositories; try again in a moment");
      else await new Promise((done) => setTimeout(done, LOCK_POLL_MS));
    }
  }
  try {
    return await work();
  } finally {
    await rmdir(lock).catch(() => undefined);
  }
}

export const readWorkflowTrust = (deps: TrustDeps): Promise<WorkflowTrust> => callConfig(deps, "GET");

/**
 * The repository a path belongs to, or null outside one. A worktree resolves to the repository it
 * was made from, because the allowlist names a project and not one checkout of it.
 */
export async function resolveRepoRoot(exec: Exec, path: string): Promise<string | null> {
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: path, timeoutMs: 10_000 });
  if (common.code !== 0) return null;
  const gitDir = common.stdout.trim();
  if (basename(gitDir) === ".git") return dirname(gitDir);
  // A bare repository or a submodule keeps its git directory elsewhere; the working tree is the repository.
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: path, timeoutMs: 10_000 });
  return top.code === 0 && top.stdout.trim() ? top.stdout.trim() : null;
}

/** `path` resolved against `base` and then to its repository, so a relative argument and a subdirectory both work. */
export const repoRootOf = (exec: Exec, path: string, base: string): Promise<string | null> => resolveRepoRoot(exec, resolve(base, path));

export interface TrustChange {
  /** What changed, one phrase each; empty when the repository was already trusted. */
  changes: string[];
  trust: WorkflowTrust;
}

/**
 * Turns on Live delivery and adds `repoRoot` to the Workflows allowlist, touching only what is
 * missing. The allowlist patch replaces the whole list, so the current one is read first and kept.
 */
export function grantWorkflowTrust(deps: TrustDeps, repoRoot: string): Promise<TrustChange> {
  return withTrustLock(deps, () => grantLocked(deps, repoRoot));
}

async function grantLocked(deps: TrustDeps, repoRoot: string): Promise<TrustChange> {
  const current = await readWorkflowTrust(deps);
  const patch: Partial<WorkflowTrust> = {};
  const changes: string[] = [];
  if (!current.liveEnabled) {
    patch.liveEnabled = true;
    changes.push("turned Live delivery on");
  }
  if (!repoAllowlisted(repoRoot, repoRoot, current.repoAllowlist)) {
    patch.repoAllowlist = [...current.repoAllowlist, repoRoot];
    changes.push(`trusted ${repoRoot} for workflows`);
  }
  if (changes.length === 0) return { changes, trust: current };
  const trust = await callConfig(deps, "PATCH", patch);
  // Never claim a grant the daemon's own answer does not hold.
  if (!repoAllowlisted(repoRoot, repoRoot, trust.repoAllowlist) || !trust.liveEnabled) {
    throw new Error("the daemon did not keep the grant for " + repoRoot + "; run the command again");
  }
  return { changes, trust };
}

export interface TrustRevoke {
  removed: boolean;
  /** True when a broader entry still covers the repository after its own entry was removed. */
  stillCovered: boolean;
  trust: WorkflowTrust;
}

/** Removes `repoRoot`'s own allowlist entry. Live delivery stays on: it is a machine-wide switch. */
export function revokeWorkflowTrust(deps: TrustDeps, repoRoot: string): Promise<TrustRevoke> {
  return withTrustLock(deps, () => revokeLocked(deps, repoRoot));
}

async function revokeLocked(deps: TrustDeps, repoRoot: string): Promise<TrustRevoke> {
  const current = await readWorkflowTrust(deps);
  const strip = (entry: string): string => (entry.length > 1 && entry.endsWith("/") ? entry.slice(0, -1) : entry);
  const kept = current.repoAllowlist.filter((entry) => strip(entry) !== repoRoot);
  const removed = kept.length !== current.repoAllowlist.length;
  const trust = removed ? await callConfig(deps, "PATCH", { repoAllowlist: kept }) : current;
  return { removed, stillCovered: repoAllowlisted(repoRoot, repoRoot, trust.repoAllowlist), trust };
}
