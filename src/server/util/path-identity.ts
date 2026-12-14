import { realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Whether `path` is one of `roots` or lies beneath one of them, by spelling and by identity.
 *
 * By spelling first: each root is compared both as given and resolved through symlinks, on a
 * path boundary, so `/a/b-c` is never inside `/a/b`. `path` should already be resolved.
 *
 * Then by identity, because spelling alone misses the same directory named twice: on a
 * case-insensitive volume `/Users/me/Code` and `/Users/me/code` are one folder, and realpath
 * keeps the spelling it was given. Walking `path` and each of its ancestors and comparing
 * device and inode with every root catches that. A path or root that cannot be stat'd simply
 * takes no part in the identity comparison.
 */
export function sameOrInsideAny(path: string, roots: readonly string[]): boolean {
  const spellings = roots.flatMap((root) => {
    try { return [root, realpathSync(root)]; } catch { return [root]; }
  });
  if (spellings.some((root) => path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`))) return true;
  const ids = new Set(roots.map(statIdentity).filter((id) => id !== null));
  if (ids.size === 0) return false;
  for (let at = path; ; at = dirname(at)) {
    const id = statIdentity(at);
    if (id && ids.has(id)) return true;
    if (dirname(at) === at) return false;
  }
}

function statIdentity(path: string): string | null {
  try {
    // BigInt, so a large device or inode number never loses precision and aliases another.
    const s = statSync(path, { bigint: true });
    return `${s.dev}:${s.ino}`;
  } catch {
    return null;
  }
}
