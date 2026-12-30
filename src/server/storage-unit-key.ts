export const POOLS_ROOT = "worktree-pools";

type UnitKind = "pool-slot" | "git-checkout" | "backup";
const containers = new Map<string, {depth: number; kind: UnitKind}>([
  [POOLS_ROOT, {depth: 3, kind: "pool-slot"}],
  ["worktrees", {depth: 2, kind: "git-checkout"}],
  ["check-worktrees", {depth: 2, kind: "git-checkout"}],
  ["workflow-v2-checkouts", {depth: 2, kind: "git-checkout"}],
  ["backups", {depth: 2, kind: "backup"}],
]);

export const MAX_UNIT_DEPTH = Math.max(...Array.from(containers.values(), unit => unit.depth));
export const CHECKOUT_ROOTS = Array.from(containers).filter(([, unit]) => unit.kind !== "backup").map(([root]) => root);

export function isGitWorktreeRoot(key: string) {
  return containers.get(key)?.kind === "git-checkout";
}

export function isUnitContainer(key: string) {
  const parts = key.split("/");
  return parts.length < (containers.get(parts[0]!)?.depth ?? 1);
}

function unitKind(key: string): UnitKind | undefined {
  const parts = key.split("/");
  const container = containers.get(parts[0]!);
  if (parts.length === container?.depth && parts.every(part => part && part !== "." && part !== "..")) {
    return container.kind;
  }
}

export function isPoolSlotKey(key: string) {
  return unitKind(key) === "pool-slot";
}

export function isCheckoutUnitKey(key: string) {
  const kind = unitKind(key);
  return kind === "pool-slot" || kind === "git-checkout";
}

/** Map either spelling of the state home to a bounded, relative accounting unit. */
export function storageUnitKey(roots: readonly string[], path: string): string | null {
  for (const root of roots) {
    const prefix = root.replace(/\/+$/, "") + "/";
    if (path === root) return "";
    if (!path.startsWith(prefix)) continue;
    const parts = path.slice(prefix.length).split("/").filter(Boolean);
    if (parts.includes("..") || parts.includes(".")) return null;
    const depth = containers.get(parts[0]!)?.depth ?? 1;
    return parts.slice(0, depth).join("/");
  }
  return null;
}
