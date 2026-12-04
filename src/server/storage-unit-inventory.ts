import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { StorageLedger } from "./storage-ledger.ts";
import { CHECKOUT_ROOTS, POOLS_ROOT, isGitWorktreeRoot, isPoolSlotKey, isUnitContainer } from "./storage-unit-key.ts";

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** Inspect only container children. Directory contents belong to the paced queue. */
export async function refreshUnitInventory(root: string, ledger: StorageLedger, startup: boolean, hooks: {
  current(): boolean;
  book(key: string, bytes: number, directory: boolean): void;
  remove(key: string): void;
  changed(key: string): void;
  worktreeInventory?(keys: Set<string>): void;
}, container?: string) {
  const device = (await lstat(root)).dev;
  const snapshot = new Map(Array.from(ledger.entries(), unit => [unit.key, unit]));
  const unchanged = (key: string) => hooks.current() && snapshot.get(key) === ledger.get(key);
  const worktrees = hooks.worktreeInventory && new Set<string>();
  async function inspect(parent: string) {
    const path = join(root, parent);
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.dev !== device) return;
    const rebuilding = worktrees && isGitWorktreeRoot(parent);
    if (rebuilding) worktrees.add(parent);
    const previous = ledger.get(parent);
    const shallowDue = parent === container || rebuilding || startup || !previous || stat.mtimeMs > previous.measuredAt;
    // Always inspect root files, backup directories and pool container mtimes.
    // An unchanged pool/worktree container needs no per-checkout stats.
    if (parent && parent !== "backups" && parent !== POOLS_ROOT && !shallowDue) return;
    const names = await readdir(path);
    const present = new Set(names);
    for (const key of snapshot.keys()) {
      if (!key || !key.startsWith(parent ? parent + "/" : "")) continue;
      const first = key.slice(parent ? parent.length + 1 : 0).split("/")[0]!;
      if (!present.has(first) && unchanged(key)) hooks.remove(key);
    }
    let remainder = stat.blocks * 512;
    let complete = true;
    const seen = new Set<number>();
    // Keep the database first when a root file has another hard link.
    names.sort((a,b) => Number(b.startsWith("harness.db")) - Number(a.startsWith("harness.db")) || a.localeCompare(b));
    for (const name of names) {
      const key = parent ? parent + "/" + name : name;
      try {
        const entry = await lstat(join(root, key));
        if (!entry.isDirectory()) {
          const bytes = seen.has(entry.ino) ? 0 : entry.blocks * 512;
          if (entry.nlink > 1) seen.add(entry.ino);
          if (worktrees && isGitWorktreeRoot(key)) worktrees.add(key);
          if (!parent && unchanged(key)) hooks.book(key, bytes, false);
          if (parent) {
            remainder += bytes;
            if (ledger.get(key) && unchanged(key)) hooks.remove(key);
          }
          for (const child of snapshot.keys()) {
            if (child.startsWith(key + "/") && unchanged(child)) hooks.remove(child);
          }
          continue;
        }
        if (entry.dev !== device) continue;
        if (rebuilding) worktrees.add(key);
        if (isUnitContainer(key)) {
          if (container === undefined) await inspect(key);
        } else if (key !== "backups/database" && unchanged(key)) {
          const unit = ledger.get(key);
          // Git can leave an empty ordinal after removing the actual checkout.
          if (!unit && isPoolSlotKey(key)) {
            if (!(await readdir(join(root, key))).length || !unchanged(key)) continue;
          }
          if (rebuilding || !unit || ((!parent || parent === "backups") && entry.mtimeMs > unit.measuredAt)) hooks.changed(key);
        }
      } catch (error) {
        if (!missing(error)) {
          if (rebuilding || (worktrees && isGitWorktreeRoot(key))) throw error;
          complete = false;
        } else if (unchanged(key) && ledger.get(key)) hooks.remove(key);
      }
    }
    if (complete && unchanged(parent) && shallowDue) {
      hooks.book(parent, remainder, true);
    }
  }
  if (container !== undefined) { await inspect(container); return; }
  if (!startup) {
    await inspect("");
    if (worktrees && hooks.current()) hooks.worktreeInventory?.(worktrees);
    return;
  }
  for (const parent of CHECKOUT_ROOTS) {
    try {
      const entry = await lstat(join(root, parent));
      if (entry.isDirectory() && entry.dev === device) await inspect(parent);
      else if (worktrees && isGitWorktreeRoot(parent) && !entry.isDirectory()) {
        worktrees.add(parent);
        if (unchanged(parent)) hooks.book(parent, entry.blocks * 512, false);
      }
    } catch (error) {
      if (!missing(error)) {
        if (worktrees && isGitWorktreeRoot(parent)) throw error;
        continue;
      }
      for (const key of snapshot.keys()) {
        if ((key === parent || key.startsWith(parent + "/")) && unchanged(key)) hooks.remove(key);
      }
    }
  }
  if (worktrees && hooks.current()) hooks.worktreeInventory?.(worktrees);
}
