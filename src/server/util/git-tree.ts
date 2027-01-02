import { spawn, type ChildProcess } from "node:child_process";
import { locateExecutable } from "../executables/locator.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { run } from "./exec.ts";

/**
 * Readers of one committed Git tree, by commit and blob id, with no working copy involved. The
 * standards reader (`src/server/standards.ts`) reads a Pipeline evidence commit with them, and the
 * repository-files gatherer's setup check (`checkRepositorySetup`) reads a default branch's commit.
 */

/** How long one `ls-tree` or `cat-file` may run. */
export const GIT_TREE_TIMEOUT_MS = 15_000;

/**
 * Git for a read that must stay local and describe exactly the named repository and commit.
 *
 * - No network. `GIT_NO_LAZY_FETCH` stops a partial clone from fetching a missing object from its
 *   promisor remote. `GIT_ALLOW_PROTOCOL` names no real protocol, so every transport is refused;
 *   it overrides `protocol.allow` and any inherited per-protocol setting such as
 *   `protocol.file.allow=always`. `protocol.allow=never` says the same on the command line for a
 *   git too old to know either variable. A read that needs an object this checkout does not have
 *   then fails instead of fetching it.
 * - No replacement objects (`--no-replace-objects`, `GIT_NO_REPLACE_OBJECTS`): a `git replace`
 *   cannot make the read describe a commit other than the one it names.
 * - Literal pathspecs (`GIT_LITERAL_PATHSPECS`): a path such as `:(exclude)guide.md` is a name.
 * - No inherited repository location (`offlineGitEnv`): `GIT_DIR`, `GIT_WORK_TREE` and the rest
 *   cannot point the read at another repository.
 */
export const OFFLINE_GIT_ARGS: readonly string[] = ["--no-replace-objects", "-c", "protocol.allow=never"];
export const OFFLINE_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "none",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_LITERAL_PATHSPECS: "1",
  GIT_TERMINAL_PROMPT: "0",
};

/** `base` with every repository-location variable removed and `OFFLINE_GIT_ENV` applied. */
export function offlineGitEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return isolatedGitEnvironment({ ...OFFLINE_GIT_ENV }, base);
}

export interface GitTreeEntry {
  mode: string;
  oid: string;
  size: number;
}

export interface GitTreeOptions {
  /**
   * Only these paths. Without `recursive`, `ls-tree` still descends into the directories a named
   * path passes through, so a nested file is listed and nothing beside it.
   */
  paths?: readonly string[];
  /** `-r`: every blob in the tree. Default true, the standards reader's whole-tree walk. */
  recursive?: boolean;
  signal?: AbortSignal;
  /** Also list submodules, as entries with mode `160000` and no size. Without it they are left out. */
  submodules?: boolean;
  /** The process runner, replaceable in tests and by a caller that sets Git's environment. */
  run?: typeof run;
}

/**
 * The blobs of `commit`'s tree, keyed by path, or null when Git failed, timed out, was stopped or
 * printed more than the buffer holds. Trees are left out, and so are submodules unless asked for; a
 * symbolic link is a blob with mode `120000`.
 */
export async function gitTreeEntries(
  repoRoot: string,
  commit: string,
  options: GitTreeOptions = {},
): Promise<Map<string, GitTreeEntry> | null> {
  // One tree walk replaces a synchronous process per possible standards path. The
  // changed-path climb can deliberately produce thousands of candidates; almost all
  // of them are absent, so asking Git once and indexing only matching blobs keeps the
  // daemon responsive and makes missing documents free.
  const args = ["-C", repoRoot, "ls-tree", ...(options.recursive === false ? [] : ["-r"]), "-z", "--long", commit];
  if (options.paths) args.push("--", ...options.paths);
  const result = await (options.run ?? run)("git", args, {
    timeoutMs: GIT_TREE_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (result.code !== 0 || result.overflowed || result.outcomeUnknown) return null;
  const entries = new Map<string, GitTreeEntry>();
  for (const raw of result.stdout.split("\0")) {
    if (!raw) continue;
    const submodule = options.submodules ? raw.match(/^(160000) commit ([0-9a-f]+)\s+-\t([\s\S]+)$/) : null;
    if (submodule?.[1] && submodule[2] && submodule[3]) {
      entries.set(submodule[3], { mode: submodule[1], oid: submodule[2], size: 0 });
      continue;
    }
    const match = raw.match(/^(\d+) blob ([0-9a-f]+)\s+(\d+)\t([\s\S]+)$/);
    if (!match || !match[1] || !match[2] || !match[3] || !match[4]) continue;
    const size = Number(match[3]);
    if (!Number.isSafeInteger(size) || size < 0) continue;
    entries.set(match[4], { mode: match[1], oid: match[2], size });
  }
  return entries;
}

/**
 * The blobs of `commit`'s tree with their mode and id only, keyed by path, or null when Git
 * failed, timed out, was stopped or overflowed. Unlike `gitTreeEntries` it asks for no sizes, so
 * it reads trees alone and never a blob: a blobless partial clone answers it in full, offline.
 */
export async function gitTreeModes(
  repoRoot: string,
  commit: string,
  options: GitTreeOptions = {},
): Promise<Map<string, { mode: string; oid: string }> | null> {
  const args = ["-C", repoRoot, "ls-tree", ...(options.recursive === false ? [] : ["-r"]), "-z", commit];
  if (options.paths) args.push("--", ...options.paths);
  const result = await (options.run ?? run)("git", args, {
    timeoutMs: GIT_TREE_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (result.code !== 0 || result.overflowed || result.outcomeUnknown) return null;
  const entries = new Map<string, { mode: string; oid: string }>();
  for (const raw of result.stdout.split("\0")) {
    const match = raw.match(/^(\d+) blob ([0-9a-f]+)\t([\s\S]+)$/);
    if (match?.[1] && match[2] && match[3]) entries.set(match[3], { mode: match[1], oid: match[2] });
  }
  return entries;
}

/**
 * At most `limit` bytes from the start of blob `oid`, or null when Git failed, timed out or was
 * stopped. Reading stops at the limit, so a large blob costs no more than its prefix.
 */
export async function gitBlobPrefix(
  repoRoot: string,
  oid: string,
  limit: number,
  options: {
    signal?: AbortSignal;
    /** Read with no network (`OFFLINE_GIT_ARGS`, `OFFLINE_GIT_ENV`), so a missing blob is a failure. */
    offline?: boolean;
    /** Laid over the environment Git was found with. A name set to undefined is removed from it. */
    env?: NodeJS.ProcessEnv;
    /** Called with the spawned git child, for a caller that must end or await exactly that process. */
    onSpawn?: (child: ChildProcess) => void;
  } = {},
): Promise<Buffer | null> {
  const { signal, offline = false, env, onSpawn } = options;
  if (signal?.aborted) return null;
  const executable = await locateExecutable("git");
  if (!executable || signal?.aborted) return null;
  const gitEnv = { ...executable.env, ...env };
  return await new Promise((resolveBlob) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable.path, [...(offline ? OFFLINE_GIT_ARGS : []), "-C", repoRoot, "cat-file", "blob", oid], {
        stdio: ["ignore", "pipe", "ignore"],
        env: offline ? offlineGitEnv(gitEnv) : gitEnv,
      });
    } catch {
      resolveBlob(null);
      return;
    }
    onSpawn?.(child);
    if (!child.stdout) {
      child.kill();
      resolveBlob(null);
      return;
    }
    const stdout = child.stdout;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stoppedAtLimit = false;
    let settled = false;
    const onAbort = (): void => {
      child.kill();
      finish(null);
    };
    const finish = (value: Buffer | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolveBlob(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, GIT_TREE_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", () => finish(null));
    stdout.on("data", (chunk: Buffer) => {
      const remaining = limit - bytes;
      if (remaining > 0) {
        const kept = chunk.subarray(0, remaining);
        chunks.push(kept);
        bytes += kept.length;
      }
      if (bytes >= limit && chunk.length > remaining) {
        stoppedAtLimit = true;
        child.kill();
      }
    });
    child.on("close", (code) => {
      finish(code === 0 || stoppedAtLimit ? Buffer.concat(chunks, bytes) : null);
    });
  });
}
