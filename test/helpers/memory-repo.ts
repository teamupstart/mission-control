import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "../temp-root.mjs";

// A throwaway git repository for the outcome ledger's memory-commit reads: commit memory files,
// get their shas, and hash their bytes the way the daemon should.

export interface MemoryRepo {
  root: string;
  git(...args: string[]): string;
  /** Write (or, with null, delete) files and commit them. Returns the new commit's full sha. */
  commit(message: string, files: Record<string, string | Buffer | null>): string;
}

/** A new repository under the test temp root, on `main`, with a committer configured. */
export function memoryRepo(prefix: string): MemoryRepo {
  const repo = checkoutAt(tempDir(prefix));
  repo.git("init", "-q", "-b", "main");
  repo.git("config", "user.email", "fixture@example.invalid");
  repo.git("config", "user.name", "Fixture");
  repo.git("config", "commit.gpgsign", "false");
  return repo;
}

/** Commit through an existing checkout, such as a worktree attached to a `memoryRepo`. */
export function checkoutAt(root: string): MemoryRepo {
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  return {
    root,
    git,
    commit(message, files) {
      for (const [path, content] of Object.entries(files)) {
        const abs = join(root, path);
        if (content === null) {
          rmSync(abs, { force: true });
          git("rm", "-q", "--cached", "--ignore-unmatch", path);
          continue;
        }
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content);
        git("add", path);
      }
      git("commit", "-q", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    },
  };
}

export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}
