import { createHash } from "node:crypto";
import { constants, copyFile, lstat, mkdir, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createSweepBudget, DependencyInventoryError, outgoingIgnoredPaths, overlappingEntries, type sweepIgnored, untrackedDependencyInventory, verifyResetKeepsPaths } from "./ignored-sweep.ts";
import { remoteDefaultRef } from "../actions.ts";
import { resetWorktreeToCommit, verifyHeadIs } from "../git/ensemble-snapshot.ts";
import { freshRemoteDefaultSha } from "../git/remote-default.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { isConductorScratchPath } from "../pipelines/conductor/scratch.ts";
import { describeCommandFailure, prepareRun, run, type RunResult } from "../util/exec.ts";
import {
  bothAttempts,
  OBSERVATION_RETRY_DELAY_MS,
  OBSERVATION_RETRY_TIMEOUT_SCALE,
  pauseFor,
} from "./observation-retry.ts";
import { withWorktreeCleanupLock } from "./cleanup-lock.ts";
import { leaseResetPreservation, matchPreservedPaths, pathsCoveredByPreservation } from "./lease-output.ts";
import { trackOwnWorktreeProcess } from "./own-processes.ts";
import {
  worktreeRepositoryIdentity,
  type WorktreeRepositoryIdentity,
} from "../util/git.ts";

export interface WorktreeRegistration {
  path: string;
  head: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
}

type InventoryFailure = { ok: false; kind: "inventoryFailure"; reason: string; outcomeUnknown: true };

function inventoryFailure(reason: string): InventoryFailure {
  return { ok: false, kind: "inventoryFailure", reason, outcomeUnknown: true };
}

export type GitResult<T> =
  | { ok: true; value: T }
  | InventoryFailure
  | { ok: false; kind?: never; reason: string; outcomeUnknown: boolean };

type ReturnedInstall = { capture: true } | { expected: string };

export interface WorktreeInspection {
  returnedInstallProof?: string;
  hasUntrackedDependencies?: boolean;
  path: string;
  head: string;
  dirty: boolean;
  trackedDirty?: boolean;
  commonDirectory: string;
  /**
   * No branch is checked out here - HEAD names a commit directly.
   *
   * A pool slot is only ever handed out detached, and this is the fact that proves it
   * rather than the comment that asserts it. A slot that arrives at the right commit while
   * still standing on the previous occupant's branch passes every other check in this
   * interface: the path matches, the repository matches, HEAD is exactly the requested
   * commit, and the tree is clean. What it then hands the next task is a branch name, and
   * the registry - correctly - reads that task's first real branch as a takeover of
   * somebody else's work episode and unbinds it.
   *
   * Observed from Git, never inferred from a stored branch column or from `rev-parse
   * --abbrev-ref` text (which answers the literal string "HEAD" for a detached checkout,
   * and would answer the same for a branch actually named `HEAD`).
   */
  detached: boolean;
}

export type PreparedWorktreeRemoval = () => Promise<GitResult<void>>;

type SweepResult = Awaited<ReturnType<typeof sweepIgnored>>;
class ResetSweepRefusal extends Error {
  constructor(readonly sweep: SweepResult) {
    super(sweep.ok ? "Report-only sweep found output that lost its ignore rule. Cleanup deferred." : sweep.reason);
  }
}
type ResetResult = GitResult<void> | { ok: false; kind: "sweepRefused"; sweep: SweepResult; reason: string; outcomeUnknown: true; beforeCheckout?: true };

export interface SelectiveReset {
  preserveBeforeClean?: (entries: string[]) => Promise<SweepResult>;
  preservePaths: readonly string[];
  omittedPaths?: readonly string[];
  installedProof?: string | null;
  invalidateClaim?: () => void;
  policyBlocker?: () => string | null;
  recordCleanup?: (outgoingIgnored: readonly string[]) => void;
  resumeCleanup?: readonly string[];
  beforeResumedCleanup?: () => Promise<string | null>;
}

export interface LeasePreservation {
  savedPaths: readonly string[];
}

interface LeaseReset extends LeasePreservation {
  envCopies?: readonly string[];
  omittedPaths?: readonly string[];
  beforeCheckout: () => Promise<string | null>;
  checkRetention: () => string | null;
  recordCleanup?: () => void;
  resumeCleanup?: boolean;
  completeCleanup?: () => void;
}

type InspectionPreservation = readonly string[] | LeasePreservation;
type ResetOptions = (SelectiveReset | LeaseReset | { invalidateLegacyClaim?: () => void }) & {
  omittedEnvCopies?: readonly string[];
};

export interface WorktreeGit {
  list(identity: WorktreeRepositoryIdentity): Promise<GitResult<WorktreeRegistration[]>>;
  inspect(path: string, preservePaths?: InspectionPreservation, returnedInstall?: ReturnedInstall,
    returningEnvCopies?: readonly string[]): Promise<GitResult<WorktreeInspection>>;
  add(identity: WorktreeRepositoryIdentity, path: string, commit: string): Promise<GitResult<void>>;
  reset(path: string, commit: string, options?: ResetOptions): Promise<ResetResult>;
  observedDefaultSha(identity: WorktreeRepositoryIdentity): Promise<GitResult<string>>;
  fetchDefaultSha(identity: WorktreeRepositoryIdentity): Promise<GitResult<string>>;
  mergedInto(path: string, targetSha: string, commitSha?: string): Promise<GitResult<boolean>>;
  prepareTerminalRemoval(identity: WorktreeRepositoryIdentity, path: string, dirty: boolean,
    registrationCurrent: () => boolean): Promise<GitResult<PreparedWorktreeRemoval>>;
  remove(identity: WorktreeRepositoryIdentity, path: string, force: boolean): Promise<GitResult<void>>;
}

async function savedOrdinaryPaths(path: string, ordinary: string[], globs: readonly string[]) {
  const saved = await matchPreservedPaths(path, globs, ordinary.map((entry) => entry.replace(/\/$/, "")));
  const kept = pathsCoveredByPreservation(ordinary, saved);
  const cleanable = ordinary.filter(entry => !kept.has(entry));
  return { ordinary, cleanable };
}

// A prior return can vouch only for the exact ordinary files it left at this HEAD.
// Git collapses nested repositories even with -uall. Their contents are unobserved.
async function ordinaryInstallProof(path: string, head: string, entries: string[]): Promise<string | undefined> {
  const hash = createHash("sha256").update(head);
  const budget = createSweepBudget();
  for (const entry of entries) {
    budget();
    const info = await lstat(join(path, entry), { bigint: true });
    if (!info.isFile() && !info.isSymbolicLink()) return undefined;
    hash.update(JSON.stringify([entry, String(info.dev), String(info.ino), String(info.size), String(info.ctimeNs)]));
  }
  return hash.digest("hex");
}

function failure(step: string, result: RunResult): GitResult<never> {
  return {
    ok: false,
    reason: describeCommandFailure(step, result),
    outcomeUnknown: result.outcomeUnknown,
  };
}

function commandFailed(result: RunResult): boolean {
  return result.code !== 0 || result.outcomeUnknown || result.overflowed;
}

function literalPathspecEnvironment() {
  return isolatedGitEnvironment({
    GIT_LITERAL_PATHSPECS: "1", GIT_GLOB_PATHSPECS: "0", GIT_NOGLOB_PATHSPECS: "0", GIT_ICASE_PATHSPECS: "0",
  });
}

async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

export function parseWorktreePorcelain(stdout: string): WorktreeRegistration[] {
  const registrations: WorktreeRegistration[] = [];
  let current: WorktreeRegistration | null = null;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) registrations.push(current);
      current = {
        path: line.slice("worktree ".length),
        head: null,
        bare: false,
        detached: false,
        locked: false,
        prunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length);
    else if (line === "bare") current.bare = true;
    else if (line === "detached") current.detached = true;
    else if (line === "locked" || line.startsWith("locked ")) current.locked = true;
    else if (line === "prunable" || line.startsWith("prunable ")) current.prunable = true;
  }
  if (current) registrations.push(current);
  return registrations;
}

/** Where a reftable repository's HEAD file points, whatever HEAD really is. */
const REFTABLE_HEAD_TARGET = "refs/heads/.invalid";

/** `headFile`'s answer for a HEAD that is a symbolic link: its contents say nothing either. */
const SYMLINK_HEAD = "(symbolic link)";

/** A linked worktree's gitfile names its private directory, possibly with a relative path. */
async function checkoutGitDirectory(path: string): Promise<string> {
  const dotGit = join(path, ".git");
  // Git follows a symbolic link to a gitfile.
  if (!(await stat(dotGit)).isFile()) return dotGit;
  const pointer = (await readFile(dotGit, "utf8")).trim();
  if (!pointer.startsWith("gitdir: ")) throw new Error("Invalid worktree gitfile");
  return resolve(path, pointer.slice("gitdir: ".length));
}

/** Git replaces the index on write. Include timestamps and size for in-place changes too. */
async function indexGeneration(indexPath: string): Promise<string> {
  const index = await lstat(indexPath, { bigint: true });
  if (!index.isFile()) throw new Error("Cannot verify the worktree index");
  return [index.dev, index.ino, index.size, index.mtimeNs, index.ctimeNs].join(":");
}

/** The trimmed contents of the checkout's own HEAD file, or null when it cannot be read. */
async function headFile(path: string): Promise<string | null> {
  try {
    const head = join(await checkoutGitDirectory(path), "HEAD");
    // Git's symbolic-link form of HEAD (`core.preferSymlinkRefs`) names a branch by linking to
    // it, and reading through the link yields that branch's commit - a detached HEAD's shape.
    if ((await lstat(head)).isSymbolicLink()) return SYMLINK_HEAD;
    return (await readFile(head, "utf8")).trim();
  } catch {
    return null;
  }
}

/** Production Git operations for the native allocator. */
/**
 * Add one configuration override through Git's environment, after any the process already
 * passes, so the argument vector each caller and test matches on stays as it is.
 */
export function withConfig(env: NodeJS.ProcessEnv, key: string, value: string): NodeJS.ProcessEnv {
  const inherited = Number(env.GIT_CONFIG_COUNT);
  const index = Number.isSafeInteger(inherited) && inherited > 0 ? inherited : 0;
  return { ...env, GIT_CONFIG_COUNT: String(index + 1), [`GIT_CONFIG_KEY_${index}`]: key, [`GIT_CONFIG_VALUE_${index}`]: value };
}

export class NativeWorktreeGit implements WorktreeGit {
  private readonly execute: typeof run;
  private readonly prepare?: typeof prepareRun;
  private readonly pause: (ms: number) => Promise<void>;

  /**
   * Every command is recorded while it runs, so occupancy never counts our own Git. `pause`
   * is the wait before an observation read's one retry, injected so a test need not wait.
   */
  constructor(executor: typeof run | { run: typeof run; prepare: typeof prepareRun } = { run, prepare: prepareRun },
    pause: (ms: number) => Promise<void> = pauseFor) {
    // A run-only adapter supports ordinary operations. Terminal removal requires an
    // explicit prepare/start contract from the same executor.
    const execute = typeof executor === "function" ? executor : executor.run;
    this.prepare = typeof executor === "function" ? undefined : executor.prepare;
    this.execute = (bin, args, opts = {}) =>
      trackOwnWorktreeProcess((onSpawn) => execute(bin, args, { ...opts, onSpawn }));
    this.pause = pause;
  }

  /**
   * One observation read, retried once (see `observation-retry.ts`). `interpret` turns a
   * command result into the read's answer. Only a failure whose outcome is unknown - a child
   * killed at its timeout or by a signal, or a malformed HEAD - is retried. A Git that
   * exited with its own error ("not a git repository", a corrupt index) is answered at
   * once rather than adding 2 s to every status read of a broken slot. One that fails twice
   * names both attempts. Mutations never come through here.
   */
  private async observe<T>(
    args: string[],
    timeoutMs: number,
    interpret: (result: RunResult) => GitResult<T> | Promise<GitResult<T>>,
  ): Promise<GitResult<T>> {
    // -C does not override inherited repository selectors. Every observation must read
    // the checkout named by the allocator, including both attempts of a retry. A read never
    // starts the repository's fsmonitor hook: guarded return reads a slot after verification,
    // when nothing the repository configures may run.
    const env = withConfig(isolatedGitEnvironment(), "core.fsmonitor", "false");
    const first = await interpret(await this.execute("git", args, { timeoutMs, env }));
    if (first.ok || !first.outcomeUnknown) return first;
    await this.pause(OBSERVATION_RETRY_DELAY_MS);
    const second = await interpret(
      await this.execute("git", args, { timeoutMs: timeoutMs * OBSERVATION_RETRY_TIMEOUT_SCALE, env }),
    );
    if (second.ok) return second;
    return {
      ...second,
      reason: bothAttempts(first.reason, second.reason),
      outcomeUnknown: first.outcomeUnknown || second.outcomeUnknown,
    };
  }

  async list(identity: WorktreeRepositoryIdentity): Promise<GitResult<WorktreeRegistration[]>> {
    const listed = await this.observe(
      ["-C", identity.mainCheckoutRoot, "worktree", "list", "--porcelain"],
      30_000,
      (result): GitResult<string> =>
        commandFailed(result) ? failure("git worktree list", result) : { ok: true, value: result.stdout },
    );
    if (!listed.ok) return listed;
    const parsed = parseWorktreePorcelain(listed.value);
    for (const registration of parsed) registration.path = await canonical(registration.path);
    return { ok: true, value: parsed };
  }

  /**
   * Whether `path`'s HEAD names a commit rather than a branch.
   *
   * `symbolic-ref --quiet HEAD` has exactly three outcomes worth telling apart, and the
   * quiet flag is what makes the middle one legible: exit 0 with a ref means a branch is
   * checked out, exit 1 with nothing on either stream means HEAD is detached, and anything
   * else - a killed child, an overflow, an unexpected code, an exit 1 that still said
   * something - is Git not having answered. The third is reported as an error rather than
   * folded into either verdict, because both verdicts gate a destructive or granting state
   * transition and "we did not find out" must not read as "detached".
   */
  private async detachedAt(path: string): Promise<GitResult<boolean>> {
    return this.observe(["-C", path, "symbolic-ref", "--quiet", "HEAD"], 15_000, (probe) => {
      if (probe.outcomeUnknown || probe.overflowed) return failure("git symbolic-ref HEAD", probe);
      if (probe.code === 0 && probe.stdout.trim().length > 0) return { ok: true, value: false };
      if (probe.code === 1 && probe.stdout.trim().length === 0 && probe.stderr.trim().length === 0) {
        return { ok: true, value: true };
      }
      return failure("git symbolic-ref HEAD", probe);
    });
  }

  private async status(path: string): Promise<GitResult<{ dirty: boolean; scratch: string[] }>> {
    return this.observe(
      ["-C", path, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      15_000,
      (status) => commandFailed(status) ? failure("git status", status) : this.statusOf(path, status),
    );
  }

  private async statusOf(
    path: string,
    status: RunResult,
  ): Promise<GitResult<{ dirty: boolean; scratch: string[] }>> {
    if (status.stdout === "") return { ok: true, value: { dirty: false, scratch: [] } };
    // NUL records keep quoted, non-ASCII and newline-bearing filenames unambiguous.
    // Any tracked record (including a rename's first record) blocks before path filtering.
    if (!status.stdout.endsWith("\0")) return { ok: true, value: { dirty: true, scratch: [] } };
    const untracked: string[] = [];
    for (const record of status.stdout.slice(0, -1).split("\0")) {
      if (!record.startsWith("?? ")) return { ok: true, value: { dirty: true, scratch: [] } };
      untracked.push(record.slice(3));
    }
    return this.scratchOnly(path, untracked);
  }

  /**
   * Clean unless an untracked path is anything but disposable scratch. Every path listed is
   * untracked; the caller has already answered "dirty" for any tracked change.
   */
  private async scratchOnly(
    path: string,
    untracked: readonly string[],
  ): Promise<GitResult<{ dirty: boolean; scratch: string[] }>> {
    const dirty: GitResult<{ dirty: boolean; scratch: string[] }> = {
      ok: true, value: { dirty: true, scratch: [] },
    };
    const scratch: string[] = [];
    for (const relative of untracked) {
      if (!isConductorScratchPath(relative)) return dirty;
      // Never treat symlinks, directories named like files, or unreadable entries as scratch.
      const parts = relative.split("/");
      let current = path;
      try {
        for (const [index, part] of parts.entries()) {
          current = join(current, part);
          const stat = await lstat(current);
          if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) return dirty;
        }
      } catch {
        return dirty;
      }
      scratch.push(relative);
    }
    return { ok: true, value: { dirty: false, scratch } };
  }

  async inspect(path: string, preservePaths?: InspectionPreservation, returnedInstall?: ReturnedInstall,
    returningEnvCopies?: readonly string[]): Promise<GitResult<WorktreeInspection>> {
    const identity = worktreeRepositoryIdentity(path);
    if (!identity) {
      return { ok: false, reason: `${path} is not a provable linked worktree`, outcomeUnknown: false };
    }
    // One read answers all three questions. Every pool observation inspects every slot, so
    // this used to be three git processes per slot per refresh - `rev-parse HEAD`,
    // `symbolic-ref --quiet HEAD` and `status` - for answers `status --branch` already carries.
    // `--no-ahead-behind` keeps it from walking history toward an upstream it does not need.
    const read = await this.observe(
      ["-C", path, "status", "--porcelain=v2", "--branch", "--no-ahead-behind", "-z", "--untracked-files=all"],
      15_000,
      (status) => commandFailed(status) ? failure("git status", status)
        : this.inspectionOf(path, status.stdout, preservePaths, returnedInstall, returningEnvCopies),
    );
    if (!read.ok) return read;
    return {
      ok: true,
      value: {
        ...read.value,
        path: await canonical(path),
        commonDirectory: identity.gitCommonDirectory,
      },
    };
  }

  /**
   * HEAD's commit, whether HEAD is detached, and whether the tree is dirty, from one
   * `status --porcelain=v2 --branch -z`.
   *
   * The headers carry what the two separate probes used to: `# branch.oid` is the commit
   * (`(initial)` on an unborn branch, which names none - a refusal, as `rev-parse HEAD`
   * was), and `# branch.head` is the branch or `(detached)`. Both gate a destructive or
   * granting transition, so a header that is missing or malformed is Git not having
   * answered - unknown, never read as "detached" or as a commit - exactly the line the
   * symbolic-ref probe drew. Entries follow: `?` is untracked; any other record (`1`, `2`,
   * `u`) is a tracked change and makes the tree dirty before any path is considered.
   */
  private async inspectionOf(
    path: string,
    stdout: string,
    preservePaths?: InspectionPreservation,
    returnedInstall?: ReturnedInstall,
    returningEnvCopies?: readonly string[],
  ): Promise<GitResult<Omit<WorktreeInspection, "path" | "commonDirectory">>> {
    const unanswered = (what: string): GitResult<never> => ({
      ok: false,
      reason: `git status --branch did not report ${what}`,
      outcomeUnknown: true,
    });
    if (!stdout.endsWith("\0")) return unanswered("a complete record");
    let oid: string | null = null;
    let branch: string | null = null;
    let tracked = false;
    const untracked: string[] = [];
    const copies = new Set(returningEnvCopies);
    const records = stdout.slice(0, -1).split("\0");
    for (let index = 0; index < records.length; index++) {
      const record = records[index]!;
      if (record.startsWith("# branch.oid ")) oid = record.slice("# branch.oid ".length);
      else if (record.startsWith("# branch.head ")) branch = record.slice("# branch.head ".length);
      else if (record.startsWith("# ")) continue;
      else if (record.startsWith("? ")) {
        const entry = record.slice(2);
        if (!copies.has(entry)) untracked.push(entry);
      }
      else {
        tracked = true;
        // A rename's original path is the record after it; it is not an entry of its own.
        if (record.startsWith("2 ")) index++;
      }
    }
    if (oid === null) return unanswered("HEAD's commit");
    if (branch === null || branch === "") return unanswered("whether HEAD is detached");
    if (oid === "(initial)") {
      return { ok: false, reason: "git status: HEAD names no commit yet", outcomeUnknown: false };
    }
    if (!/^[0-9a-f]{40}$/.test(oid)) return unanswered("HEAD as a full commit id");
    // `(detached)` is also a legal branch name, and status prints it identically. With the
    // files ref backend the HEAD file settles it without another process: a detached HEAD
    // holds a commit, a branch a ref. A reftable repository keeps only a fixed stub there
    // (`ref: refs/heads/.invalid`), and a symbolic-link HEAD reads as its branch's commit;
    // neither says anything, so both ask git instead.
    if (branch === "(detached)") {
      const head = await headFile(path);
      if (head === null) return unanswered("whether HEAD is detached");
      // Git reads `ref:` followed by any ASCII whitespace as a symbolic ref, not just one space.
      const symbolic = /^ref:[ \t\n\v\f\r]*(.+)$/.exec(head);
      if (head === SYMLINK_HEAD || symbolic?.[1] === REFTABLE_HEAD_TARGET) {
        const detached = await this.detachedAt(path);
        if (!detached.ok) return detached;
        if (!detached.value) branch = "(a branch named (detached))";
      } else if (symbolic) {
        branch = symbolic[1]!;
      } else if (head !== oid) {
        // A direct HEAD is the commit itself. One that is not the commit status just reported
        // means HEAD moved between the two reads, and neither answer can be trusted alone.
        return unanswered("one HEAD: it moved during the inspection");
      }
    }
    // Only untracked entries can be part of a warm install. Tracked changes
    // inside those same directories still make a checkout dirty.
    let ordinary = untracked;
    let hasUntrackedDependencies = false;
    let returnedInstallProof: string | undefined;
    if (!tracked && untracked.length && (preservePaths || (returnedInstall && "expected" in returnedInstall))) {
      try {
        const inventory = preservePaths && "savedPaths" in preservePaths
          ? await savedOrdinaryPaths(path, untracked, preservePaths.savedPaths)
          : await untrackedDependencyInventory(path, oid, preservePaths, false);
        if (preservePaths) {
          ordinary = inventory.cleanable;
          const cleanable = new Set(ordinary);
          hasUntrackedDependencies = inventory.ordinary.some(entry => !cleanable.has(entry.replace(/\/$/, "")));
        }
        if (returnedInstall && inventory.ordinary.length) {
          if ("capture" in returnedInstall && !ordinary.length) {
            returnedInstallProof = await ordinaryInstallProof(path, oid, inventory.ordinary);
          } else if ("expected" in returnedInstall && ordinary.length &&
              await ordinaryInstallProof(path, oid, inventory.ordinary) === returnedInstall.expected) {
            const verified = new Set(inventory.ordinary);
            ordinary = ordinary.filter(entry => !verified.has(entry));
          }
        }
      } catch (error) {
        return inventoryFailure(`Could not verify untracked dependencies: ${String(error)}`);
      }
    }
    const status = tracked
      ? { ok: true as const, value: { dirty: true, scratch: [] } }
      : await this.scratchOnly(path, ordinary);
    if (!status.ok) return status;
    return {
      ok: true,
      value: { head: oid, detached: branch === "(detached)", dirty: status.value.dirty, trackedDirty: tracked,
        ...(hasUntrackedDependencies && { hasUntrackedDependencies }),
        ...(returnedInstallProof && { returnedInstallProof }) },
    };
  }

  async add(
    identity: WorktreeRepositoryIdentity,
    path: string,
    commit: string,
  ): Promise<GitResult<void>> {
    const parent = dirname(path);
    await mkdir(parent, { recursive: true });
    const [stat, physicalParent] = await Promise.all([lstat(parent), realpath(parent)]);
    if (!stat.isDirectory() || stat.isSymbolicLink() || physicalParent !== resolve(parent)) {
      return {
        ok: false,
        reason: `worktree parent ${parent} is not an exact physical directory`,
        outcomeUnknown: false,
      };
    }
    const result = await this.execute(
      "git",
      ["-C", identity.mainCheckoutRoot, "worktree", "add", "--detach", path, commit],
      { timeoutMs: 60_000 },
    );
    if (commandFailed(result)) return failure("git worktree add", result);
    return { ok: true, value: undefined };
  }

  async reset(path: string, commit: string, options?: ResetOptions): Promise<ResetResult> {
    try {
      const [stat, physical] = await Promise.all([lstat(path), realpath(path)]);
      if (!stat.isDirectory() || stat.isSymbolicLink() || physical !== resolve(path)) {
        return {
          ok: false,
          reason: `worktree ${path} is not an exact physical directory`,
          outcomeUnknown: false,
        };
      }
    } catch (error) {
      return {
        ok: false,
        reason: `worktree ${path} could not be physically verified: ${String(error)}`,
        outcomeUnknown: false,
      };
    }
    // Release the branch BEFORE the file reset, not after, and never by deleting it.
    //
    // A pool slot is reused, so the checkout it is handed back for reuse may still be
    // standing on the finished occupant's branch. `reset --hard` alone would leave it
    // there and drag the branch's TIP to the new commit as a side effect: the next task
    // starts on a name that already has a pull request, and its first real branch reads to
    // the registry as one feature branch replacing another, which is a work-episode
    // takeover and unbinds the task. Detaching first makes the reset a pure file
    // operation on a checkout that holds no name.
    //
    // `--force` because this is the destructive pool reset - the tree's contents are about
    // to be replaced wholesale, so a checkout that refused over local edits would only
    // move the failure one line later. The branch REF is left exactly where it was: the
    // commits under it are somebody's finished work, and dropping the name here would be a
    // deletion nothing asked for and nothing recorded.
    const selective = options && "preservePaths" in options ? options : undefined;
    const invalidateLegacyClaim = options && "invalidateLegacyClaim" in options ? options.invalidateLegacyClaim : undefined;
    const leasePreservation = options && "savedPaths" in options ? options : undefined;
    const omittedCopies = options?.omittedEnvCopies;
    let outgoingIgnored = selective?.resumeCleanup ?? [];
    if (!selective?.resumeCleanup && (invalidateLegacyClaim || selective?.preserveBeforeClean)) {
      try { outgoingIgnored = await outgoingIgnoredPaths(path); }
      catch (error) {
        if (!invalidateLegacyClaim) return inventoryFailure(String(error));
        invalidateLegacyClaim();
      }
    }
    const omittedPaths = selective?.omittedPaths;
    if (omittedPaths?.length) {
      try {
        await verifyResetKeepsPaths(path, commit, omittedPaths, "a dependency omitted from the archive");
      } catch (error) {
        return inventoryFailure(String(error));
      }
    }
    try {
      if (!selective?.resumeCleanup) {
        const checkout = async (): Promise<ResetResult> => {
          let saved: string[] = [];
          if (leasePreservation) {
            try {
              // Rebuild exclusions on retry without repeating the forced checkout.
              const copies = leasePreservation.envCopies ?? [];
              const preservation = await leaseResetPreservation(path, leasePreservation.savedPaths, copies);
              // Only guarded env cleanup may unlink a recorded copy, even if ownership
              // changes while Git clean is running.
              saved = [...new Set([...preservation.saved, ...copies])];
              const { protectedPaths } = preservation;
              const omitted = leasePreservation.omittedPaths ?? [];
              if (pathsCoveredByPreservation(omitted, protectedPaths).size !== omitted.length) {
                if (leasePreservation.resumeCleanup) {
                  throw new ResetSweepRefusal({ ok: false, category: "capacity", reason: "The clean would remove a path omitted from the archive" });
                }
                return this.beforeCheckoutRefusal("The reset would remove a path omitted from the archive");
              }
              if (leasePreservation.resumeCleanup) {
                const blocker = await leasePreservation.beforeCheckout();
                if (blocker) throw new ResetSweepRefusal({ ok: false, category: "capacity", reason: blocker });
                await verifyHeadIs(path, commit);
                return this.cleanLeasePaths(path, commit, saved, leasePreservation);
              }
              // Ignored copies were outside the archive and may become tracked at checkout.
              if (omittedCopies?.length) {
                await verifyResetKeepsPaths(path, commit, omittedCopies, "a recorded env copy omitted from the archive");
              }
              if (protectedPaths.length) await verifyResetKeepsPaths(path, commit, protectedPaths, "a saved preservation path");
              const blocker = await leasePreservation.beforeCheckout();
              if (blocker) return this.beforeCheckoutRefusal(blocker);
            } catch (error) {
              if (leasePreservation.resumeCleanup) throw error;
              return this.beforeCheckoutRefusal(`Saved preservation paths could not be protected: ${String(error)}`);
            }
          }
          const savedOmissions = leasePreservation?.omittedPaths ?? selective?.omittedPaths ?? [];
          const omitted = [...savedOmissions, ...(omittedCopies ?? [])].map(entry => entry.replace(/\/$/, ""));
          const checkRetention = () => leasePreservation?.checkRetention() ?? selective?.policyBlocker?.();
          let checkedIndex: { path: string; generation: string } | undefined;
          try {
            // Bound both the argument list and the output. Unrelated index entries
            // must not exhaust the buffer, and omitted names can contain Git globs.
            if (omitted.length) {
              const index = join(await checkoutGitDirectory(path), "index");
              checkedIndex = { path: index, generation: await indexGeneration(index) };
            }
            for (let i = 0; i < omitted.length; i += 32) {
              const indexed = await this.execute("git", ["-C", path, "ls-files", "--cached", "-z", "--", ...omitted.slice(i, i + 32)], {
                timeoutMs: 60_000, env: literalPathspecEnvironment(),
              });
              if (commandFailed(indexed) || indexed.stderr || (indexed.stdout && !indexed.stdout.endsWith("\0"))) {
                return this.beforeCheckoutRefusal("Git could not verify the index for paths omitted from the archive");
              }
              if (indexed.stdout) {
                return this.beforeCheckoutRefusal("A path omitted from the archive is now tracked or staged");
              }
            }
            // For omissions, the last policy check runs under Git's index lock below.
            const blocker = !checkedIndex && checkRetention();
            if (blocker) return this.beforeCheckoutRefusal(blocker);
          } catch (error) {
            return this.beforeCheckoutRefusal(`Checkout safety checks failed: ${String(error)}`);
          }
          const detach = await this.checkoutWithCheckedIndex(path, commit, checkedIndex, checkRetention);
          if ("ok" in detach) return detach;
          if (commandFailed(detach)) return {
            ok: false,
            reason: describeCommandFailure("git checkout --force --detach", detach),
            outcomeUnknown: detach.outcomeUnknown || detach.overflowed,
          };
          if (leasePreservation) {
            leasePreservation.recordCleanup?.();
            return this.cleanLeasePaths(path, commit, saved, leasePreservation);
          }
          return { ok: true, value: undefined };
        };
        const detached = await (selective || leasePreservation || omittedCopies?.length ? withWorktreeCleanupLock(checkout) : checkout());
        if (!detached.ok) return detached;
      }
      if (invalidateLegacyClaim && outgoingIgnored.length) {
        // Forced checkout has installed the target ignore rules. Retire the warm
        // claim before legacy clean can remove any previously ignored install.
        let atRisk = true;
        try {
          const { ordinary } = await untrackedDependencyInventory(path, commit, undefined);
          atRisk = ordinary.length > 0 && (await overlappingEntries(path, outgoingIgnored, ordinary)).length > 0;
        } catch { /* A partial inventory cannot establish a warm cache hit. */ }
        if (atRisk) invalidateLegacyClaim();
      }
      if (selective) {
        // Forced checkout already installed the target index and files. Selective
        // cleanup has no second hard reset that could race a preservation save.
        await verifyHeadIs(path, commit);
        if (!selective.resumeCleanup) selective.recordCleanup?.(outgoingIgnored);
        await this.cleanSelectivePaths(path, commit, selective, outgoingIgnored);
        await verifyHeadIs(path, commit);
      } else if (!leasePreservation) {
        await resetWorktreeToCommit(path, commit);
      }
      // Prove the cleanup left the slot detached before granting or releasing its lease.
      const detached = await this.detachedAt(path);
      if (!detached.ok) return detached;
      if (!detached.value) {
        return {
          ok: false,
          reason: `worktree ${path} still holds a branch after being reset to ${commit}`,
          outcomeUnknown: false,
        };
      }
      return { ok: true, value: undefined };
    } catch (error) {
      if (error instanceof ResetSweepRefusal) {
        return { ok: false, kind: "sweepRefused", sweep: error.sweep, reason: error.message, outcomeUnknown: true };
      }
      if (error instanceof DependencyInventoryError) {
        return inventoryFailure(error.message);
      }
      // The shared helper deliberately exposes one error rather than subprocess health.
      // Classify the mutation conservatively: Git may have reset before a later clean or
      // verification failed, so callers must reconcile instead of double-acquiring.
      return { ok: false, reason: String(error), outcomeUnknown: true };
    }
  }

  /**
   * Reserve Git's own index lock before accepting the batch results. Checkout updates
   * the locked copy via index.lock.lock, so no other Git writer can commit an index
   * between our generation check and publication of the checkout's index.
   */
  private async checkoutWithCheckedIndex(path: string, commit: string, index: { path: string; generation: string } | undefined,
    checkRetention: () => string | null | undefined): Promise<RunResult | ResetResult> {
    const args = ["-C", path, "checkout", "--force", "--detach", commit];
    if (!index) return this.execute("git", args, { timeoutMs: 60_000 });
    const lock = index.path + ".lock";
    const options = { timeoutMs: 60_000, env: isolatedGitEnvironment({ GIT_INDEX_FILE: lock }) };
    let start: () => Promise<RunResult>;
    try {
      if (this.prepare) {
        const prepared = await this.prepare("git", args, options);
        if (!prepared) return this.beforeCheckoutRefusal("Git checkout could not be prepared");
        start = () => trackOwnWorktreeProcess(prepared);
      } else {
        start = () => this.execute("git", args, options);
      }
      await copyFile(index.path, lock, constants.COPYFILE_EXCL);
    } catch (error) {
      return this.beforeCheckoutRefusal(`Could not reserve the Git index for checkout: ${String(error)}`);
    }
    let published = false;
    try {
      let originalInode: bigint;
      try {
        originalInode = (await lstat(lock, { bigint: true })).ino;
        if (await indexGeneration(index.path) !== index.generation) {
          return this.beforeCheckoutRefusal("Git index changed while checking paths omitted from the archive");
        }
        const blocker = checkRetention();
        if (blocker) return this.beforeCheckoutRefusal(blocker);
      } catch (error) {
        return this.beforeCheckoutRefusal(`Checkout safety checks failed: ${String(error)}`);
      }
      const result = await start();
      if (commandFailed(result)) {
        // Git commits its index by rename before running post-checkout. A hook
        // failure still needs that index published, even on a same-HEAD reset.
        // An untouched or partially written copy is not a committed index.
        const current = await lstat(lock, { bigint: true });
        if (!current.isFile() || current.ino === originalInode) return result;
        const head = await this.execute("git", ["-C", path, "rev-parse", "--verify", "HEAD"], options);
        if (commandFailed(head) || head.stdout.trim() !== commit) return result;
      }
      await rename(lock, index.path);
      published = true;
      return result;
    } finally {
      if (!published) await unlink(lock);
    }
  }

  private async cleanLeasePaths(path: string, commit: string, saved: string[], lease: LeaseReset): Promise<ResetResult> {
    // Anchor and quote each concrete path as a literal Git exclude pattern.
    const excludes = saved.flatMap((entry) => ["-e", `/${entry.replace(/[\\*?[\] ]/g, "\\$&")}`]);
    const blocked = lease.checkRetention();
    if (blocked) throw new ResetSweepRefusal({ ok: false, category: "capacity", reason: blocked });
    const clean = await this.execute("git", ["-C", path, "clean", "-fd", ...excludes], { timeoutMs: 60_000 });
    if (commandFailed(clean)) throw new Error(describeCommandFailure("git clean -fd", clean));
    await verifyHeadIs(path, commit);
    lease.completeCleanup?.();
    return { ok: true, value: undefined };
  }

  private beforeCheckoutRefusal(reason: string): ResetResult {
    return { ok: false, kind: "sweepRefused", sweep: { ok: false, category: "capacity", reason },
      reason, outcomeUnknown: true, beforeCheckout: true };
  }

  private async cleanSelectivePaths(path: string, commit: string, selective: SelectiveReset,
    outgoingIgnored: readonly string[]): Promise<void> {
    const omittedPaths = selective.omittedPaths;
    const inventory = async () => {
      const result = await untrackedDependencyInventory(path, commit, selective.preservePaths, true, selective.installedProof);
      if (omittedPaths?.length && result.cleanable.length) {
        // Check both a cleanable parent of an omitted file and a cleanable child
        // of an omitted nested repository.
        const removed = new Set(result.cleanable);
        const kept = new Set(omittedPaths.map(entry => entry.replace(/\/$/, "")));
        const overlaps = (entry: string, other: Set<string>) => {
          for (let part = entry; part !== "."; part = dirname(part)) {
            if (other.has(part)) return true;
          }
          return false;
        };
        const conflict = [...kept].find(entry => overlaps(entry, removed)) ?? result.cleanable.find(entry => overlaps(entry, kept));
        if (conflict) throw new DependencyInventoryError(`Selective clean overlaps a dependency omitted from the archive: ${conflict}`);
      }
      return result;
    };
    let { cleanable: paths, displacesInstall } = await inventory();
    if (selective.preserveBeforeClean && outgoingIgnored.length && paths.length) {
      const stillAtRisk = (cleanable: string[]) =>
        overlappingEntries(path, outgoingIgnored, cleanable).catch(error => { throw new DependencyInventoryError(String(error)); });
      const previouslyIgnored = await stillAtRisk(paths);
      if (previouslyIgnored.length) {
        const sweep = await selective.preserveBeforeClean(previouslyIgnored);
        if (!sweep.ok || "wouldSweep" in sweep) throw new ResetSweepRefusal(sweep);
        ({ cleanable: paths, displacesInstall } = await inventory());
        if ((await stillAtRisk(paths)).length) {
          throw new DependencyInventoryError("Previously ignored output remains eligible for selective clean");
        }
      }
    }
    if (paths.length && displacesInstall) selective.invalidateClaim?.();
    const env = literalPathspecEnvironment();
    for (let i = 0; i < paths.length; i += 32) {
      await withWorktreeCleanupLock(async () => {
        const blocked = i === 0 ? await selective.beforeResumedCleanup?.() : undefined;
        const blocker = blocked ?? selective.policyBlocker?.();
        if (blocker) throw new ResetSweepRefusal({ ok: false, category: "capacity", reason: blocker });
        const result = await this.execute("git", ["-C", path, "clean", "-fd", "--", ...paths.slice(i, i + 32)], {
          timeoutMs: 60_000, env,
        });
        if (commandFailed(result)) throw new Error(describeCommandFailure("git clean -fd", result));
      });
    }
  }

  async observedDefaultSha(identity: WorktreeRepositoryIdentity): Promise<GitResult<string>> {
    const target = await remoteDefaultRef(identity.mainCheckoutRoot);
    if (!target) {
      return { ok: false, reason: "no remote default branch is available", outcomeUnknown: false };
    }
    const resolved = await this.execute(
      "git",
      ["-C", identity.mainCheckoutRoot, "rev-parse", target],
      { timeoutMs: 15_000 },
    );
    if (commandFailed(resolved)) return failure(`git rev-parse ${target}`, resolved);
    const sha = resolved.stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) {
      return { ok: false, reason: `${target} did not resolve to a full commit id`, outcomeUnknown: false };
    }
    return { ok: true, value: sha };
  }

  /**
   * Where Return puts a slot: the newest commit on the branch origin advertises TODAY.
   *
   * Not `observedDefaultSha`, which reads the checkout's cached `refs/remotes/origin/HEAD`
   * and is the right answer for a status panel describing what this clone knows. A fetch
   * does not refresh that cache, so a repository whose default was renamed server-side
   * would have every returned slot parked on the old branch's tip forever, and every task
   * leased from that slot would start there. Dispatch asks the remote the same question
   * through the same helper so the two cannot drift apart.
   */
  async fetchDefaultSha(identity: WorktreeRepositoryIdentity): Promise<GitResult<string>> {
    return freshRemoteDefaultSha(identity.mainCheckoutRoot, this.execute);
  }

  async mergedInto(path: string, targetSha: string, commitSha = "HEAD"): Promise<GitResult<boolean>> {
    const result = await this.execute(
      "git",
      ["-C", path, "merge-base", "--is-ancestor", commitSha, targetSha],
      { timeoutMs: 15_000 },
    );
    if (result.outcomeUnknown || result.overflowed) {
      return failure("git merge-base --is-ancestor", result);
    }
    if (result.code === 0) return { ok: true, value: true };
    if (result.code === 1) return { ok: true, value: false };
    return failure("git merge-base --is-ancestor", result);
  }

  /** Complete every asynchronous Git preflight before the manager checks for users and
   * commits the handoff. The returned operation starts one Git command without yielding. */
  async prepareTerminalRemoval(identity: WorktreeRepositoryIdentity, path: string, dirty: boolean,
    registrationCurrent: () => boolean): Promise<GitResult<PreparedWorktreeRemoval>> {
    let force = dirty;
    if (!dirty) {
      const status = await this.status(path);
      if (!status.ok) return status;
      if (status.value.dirty) {
        return { ok: false, reason: "checkout changed during removal preflight", outcomeUnknown: false };
      }
      // The terminal policy authorizes discarding these files. Remove scratch with the
      // checkout in one command, so no asynchronous git clean separates the guards and removal.
      // Git also requires force for a clean initialized submodule. The checkout
      // manifest suffices to select the authorized form; registration is checked again at start.
      force = status.value.scratch.length > 0 || (await lstat(join(path, ".gitmodules")).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      })) !== null;
    }
    if (!this.prepare) return { ok: false, reason: "Git executor cannot prepare removal", outcomeUnknown: false };
    const start = await this.prepare("git", this.removeArgs(identity, path, force),
      { timeoutMs: 60_000, env: isolatedGitEnvironment() });
    if (!start) return { ok: false, reason: "git executable is unavailable", outcomeUnknown: false };
    return { ok: true, value: async () => {
      if (!registrationCurrent()) return { ok: false, reason: "checkout registration changed", outcomeUnknown: false };
      return this.removalResult(await trackOwnWorktreeProcess(start));
    } };
  }

  async remove(
    identity: WorktreeRepositoryIdentity,
    path: string,
    force: boolean,
  ): Promise<GitResult<void>> {
    if (!force) {
      const status = await this.status(path);
      if (!status.ok) return status;
      if (status.value.dirty) {
        return { ok: false, reason: "worktree has changes other than disposable scratch", outcomeUnknown: false };
      }
      if (status.value.scratch.length > 0) {
        // Clean exact untracked files only. Git protects files added to the index since
        // status, and the directory exclusions protect a file replaced by a directory.
        const cleaned = await this.execute("git", [
          "-C", path, "clean", "-f",
          ...status.value.scratch.flatMap((file) => ["-e", `/${file}/`]),
          "--", ...status.value.scratch.map((file) => `:(literal)${file}`),
        ], { timeoutMs: 30_000 });
        if (commandFailed(cleaned)) return failure("git clean scratch", cleaned);
      }
    }
    return this.removalResult(await this.execute("git", this.removeArgs(identity, path, force), { timeoutMs: 60_000 }));
  }

  private removeArgs(identity: WorktreeRepositoryIdentity, path: string, force: boolean): string[] {
    return ["-C", identity.mainCheckoutRoot, "worktree", "remove", ...(force ? ["--force"] : []), path];
  }

  private removalResult(result: RunResult): GitResult<void> {
    if (commandFailed(result)) return failure("git worktree remove", result);
    return { ok: true, value: undefined };
  }
}
