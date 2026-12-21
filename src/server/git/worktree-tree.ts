import { lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../util/exec.ts";

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): ReturnType<typeof run> {
  return run("git", ["-C", cwd, ...args], { timeoutMs: 60_000, env });
}

function requireOk(step: string, result: Awaited<ReturnType<typeof run>>, trim = true): string {
  if (result.code !== 0) {
    throw new Error(`${step} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  return trim ? result.stdout.trim() : result.stdout;
}

function requireObjectId(step: string, value: string): string {
  if (!OBJECT_ID.test(value)) throw new Error(`${step} returned an invalid git object id`);
  return value;
}

/** Remove inherited repository selectors before running git against an explicit checkout. */
export function isolatedGitEnvironment(
  extra: NodeJS.ProcessEnv = {},
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const inherited of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_INDEX_FILE",
  ]) {
    delete env[inherited];
  }
  return { ...env, ...extra };
}

export interface CapturedWorktreeTree {
  /** Complete tracked and nonignored worktree content, independent of commit identity. */
  treeOid: string;
  /** HEAD at the start of capture, or null for an unborn branch. */
  headOid: string | null;
  publicationTreeOid: string;
  unpublishedPaths: string[];
}

export interface CaptureWorktreeTreeOptions {
  /** Persist newly hashed objects in the repository when a later Git operation needs the tree. */
  objectStorage?: "temporary" | "repository";
  /** Exact validated, retained local artifacts. Tracked paths can never be excluded. */
  localArtifacts?: readonly { path: string; sha256: string }[];
}

export class LocalArtifactChangedError extends Error {
  constructor(readonly path: string) {
    super(`Local artifact changed during capture: ${path}`);
    this.name = "LocalArtifactChangedError";
  }
}

/**
 * Hash the complete worktree through a temporary index without changing its branch, files,
 * or real index. The returned tree id is the content-semantic identity used by snapshots
 * and workflow shipping proofs.
 */
export async function captureWorktreeTree(
  worktreePath: string,
  options: CaptureWorktreeTreeOptions = {},
): Promise<CapturedWorktreeTree> {
  const indexDir = mkdtempSync(join(tmpdir(), "mission-worktree-tree-"));
  const baseEnv = isolatedGitEnvironment();
  try {
    const objectStore = requireOk(
      "git object store discovery",
      await git(worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], baseEnv),
    );
    const extraEnv: NodeJS.ProcessEnv = { GIT_INDEX_FILE: join(indexDir, "index") };
    if (options.objectStorage !== "repository") {
      const temporaryObjects = join(indexDir, "objects");
      mkdirSync(temporaryObjects);
      extraEnv.GIT_OBJECT_DIRECTORY = temporaryObjects;
      extraEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = objectStore;
    }
    const env = isolatedGitEnvironment(extraEnv);
    const tracked = new Set(requireOk("git ls-files", await git(worktreePath,
      ["ls-files", "-z"], baseEnv), false).split("\0"));
    const head = await git(worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], env);
    const headOid = head.code === 0 && OBJECT_ID.test(head.stdout.trim())
      ? head.stdout.trim()
      : null;
    requireOk(
      "git read-tree",
      await git(worktreePath, headOid ? ["read-tree", headOid] : ["read-tree", "--empty"], env),
    );
    requireOk("git add -A", await git(worktreePath, ["add", "-A"], env));
    const treeOid = requireObjectId(
      "git write-tree",
      requireOk("git write-tree", await git(worktreePath, ["write-tree"], env)),
    );
    if (headOid) {
      for (const path of requireOk("git ls-tree", await git(worktreePath,
        ["ls-tree", "-r", "--name-only", "-z", headOid], env), false).split("\0")) tracked.add(path);
    }
    for (const artifact of options.localArtifacts ?? []) {
      if (tracked.has(artifact.path)) throw new Error(`Tracked artifact must be published: ${artifact.path}`);
      const entry = requireOk("git ls-files", await git(worktreePath,
        ["ls-files", "--stage", "--", artifact.path], env));
      if (!/^100(?:644|755) /.test(entry)) throw new LocalArtifactChangedError(artifact.path);
      // Receipts describe raw retained bytes. The temporary index may contain a different
      // representation after clean filters or line-ending normalization.
      const rawOid = requireObjectId("raw artifact object", requireOk("git hash-object",
        await git(worktreePath, ["hash-object", "-w", "--no-filters", "--", artifact.path], env)));
      const blob = requireOk("git cat-file", await git(worktreePath, ["cat-file", "blob", rawOid], env), false);
      if (createHash("sha256").update(blob).digest("hex") !== artifact.sha256) {
        throw new LocalArtifactChangedError(artifact.path);
      }
      requireOk("git update-index", await git(worktreePath,
        ["update-index", "--force-remove", "--", artifact.path], env));
    }
    const publicationTreeOid = requireObjectId("publication tree", requireOk("git write-tree",
      await git(worktreePath, ["write-tree"], env)));
    const unpublishedPaths = requireOk("publication diff", await git(worktreePath,
      headOid ? ["diff", "--name-only", "-z", headOid, publicationTreeOid, "--"]
        : ["ls-tree", "-r", "--name-only", "-z", publicationTreeOid], env), false)
      .split("\0").filter(Boolean);
    return { treeOid, headOid, publicationTreeOid, unpublishedPaths };
  } catch (error) {
    // A validated file can disappear during `git add` or the later raw-byte read, before
    // its index entry or digest can be compared. Classify only an observed file change;
    // unrelated Git failures still propagate and the caller retries at most once.
    if (!(error instanceof LocalArtifactChangedError) && options.localArtifacts?.length) {
      const root = await git(worktreePath, ["rev-parse", "--show-toplevel"], baseEnv);
      if (root.code === 0) {
        for (const artifact of options.localArtifacts) {
          let changed = false;
          try { changed = !lstatSync(join(root.stdout.trim(), artifact.path)).isFile(); }
          catch (statError) {
            changed = ["ENOENT", "ENOTDIR"].includes((statError as NodeJS.ErrnoException).code ?? "");
          }
          if (changed) throw new LocalArtifactChangedError(artifact.path);
        }
      }
    }
    throw error;
  } finally {
    rmSync(indexDir, { recursive: true, force: true });
  }
}
