import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR } from "../config.ts";
import { worktreeRepositoryIdentity } from "../util/git.ts";
import { NativeWorktreeGit } from "../worktrees/git.ts";
import type { V2Processes } from "./processes.ts";
import type { CopyRepo, V2Store } from "./store.ts";

// Throwaway checkouts of a round's copy, for a reviewer that only works in one. They have a folder
// of their own, because everything that owns V1's checkouts may remove what it doesn't know.

export const V2_CHECKOUTS_DIR = join(STATE_DIR, "workflow-v2-checkouts");

export class ReviewCheckouts {
  private readonly git = new NativeWorktreeGit();

  constructor(private readonly folder: string = V2_CHECKOUTS_DIR) {}

  /**
   * Check the copy out, let `work` use it, and remove it again. While `busy` something may still be
   * writing there, so it stays for the sweep, and no other checkout is made for the same Command.
   */
  async with<T>(rowId: string, repo: CopyRepo, busy: () => boolean, work: (root: string) => Promise<T>): Promise<T> {
    if (busy()) throw new Error("what it started before is still running");
    mkdirSync(this.folder, { recursive: true });
    const path = join(realpathSync(this.folder), `${rowId}-${repo.slot}`);
    await this.remove(path, repo.root);
    try {
      const identity = worktreeRepositoryIdentity(repo.root);
      if (!identity) throw new Error(`${repo.name}'s Git repository couldn't be read`);
      const added = await this.git.add(identity, path, repo.commit);
      if (!added.ok) throw new Error(added.reason);
      return await work(path);
    } finally {
      if (!busy()) await this.remove(path, repo.root);
    }
  }

  private async remove(path: string, repoRoot: string | null): Promise<void> {
    if (!existsSync(path)) return;
    const identity = worktreeRepositoryIdentity(repoRoot) ?? worktreeRepositoryIdentity(path);
    if (identity && (await this.git.remove(identity, path, true)).ok) return;
    rmSync(path, { recursive: true, force: true });
    // Git forgets a checkout whose folder is gone when it is told to remove it.
    if (identity) await this.git.remove(identity, path, true);
  }

  /** What a daemon that died left here. A Command that starts again removes its own. */
  async sweep(store: V2Store, processes: V2Processes): Promise<void> {
    if (!existsSync(this.folder)) return;
    for (const name of readdirSync(this.folder)) {
      const rowId = name.slice(0, name.lastIndexOf("-repo-"));
      const row = store.results.get(rowId);
      if (row && row.state !== "done") continue;
      // Something may still be writing there. The next start tries again.
      if (row && !(await processes.gone(rowId))) continue;
      await this.remove(join(realpathSync(this.folder), name), null);
    }
  }
}
