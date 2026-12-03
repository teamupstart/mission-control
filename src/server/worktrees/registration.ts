import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Linked checkout and private Git directory point at each other. Paths and HEAD alone
// can match a newly registered checkout; include the physical identities on both sides.
function pointer(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > 4096) throw new Error("invalid Git worktree pointer");
    const bytes = Buffer.alloc(stat.size + 1);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) throw new Error("Git worktree pointer changed");
    return bytes.toString("utf8", 0, stat.size).replace(/\r?\n$/, "");
  } finally {
    closeSync(fd);
  }
}

export function checkoutRegistration(path: string, commonDirectory: string): string | null {
  try {
    const dotGit = join(path, ".git");
    const target = pointer(dotGit);
    if (!target.startsWith("gitdir: ") || realpathSync(path) !== path) return null;
    const admin = resolve(path, target.slice("gitdir: ".length));
    if (dirname(admin) !== join(commonDirectory, "worktrees") || realpathSync(admin) !== admin ||
        resolve(admin, pointer(join(admin, "gitdir"))) !== dotGit ||
        resolve(admin, pointer(join(admin, "commondir"))) !== commonDirectory ||
        lstatSync(join(admin, "locked"), { throwIfNoEntry: false })) return null;
    const identities = [path, dotGit, admin, join(admin, "gitdir")].map(entry => {
      const stat = lstatSync(entry, { bigint: true });
      return [String(stat.dev), String(stat.ino), String(stat.birthtimeNs), stat.isFile() ? String(stat.ctimeNs) : null];
    });
    return JSON.stringify([admin, identities]);
  } catch {
    return null;
  }
}
