/** Map either spelling of the state home to a bounded, relative accounting unit. */
export function storageUnitKey(roots: readonly string[], path: string): string | null {
  for (const root of roots) {
    const prefix = root.replace(/\/+$/, "") + "/";
    if (path === root) return "";
    if (!path.startsWith(prefix)) continue;
    const parts = path.slice(prefix.length).split("/").filter(Boolean);
    if (parts.includes("..") || parts.includes(".")) return null;
    const depth = parts[0] === "worktree-pools" ? 3
      : ["worktrees", "check-worktrees", "backups"].includes(parts[0] ?? "") ? 2 : 1;
    return parts.slice(0, depth).join("/");
  }
  return null;
}
