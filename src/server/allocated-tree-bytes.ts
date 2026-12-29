import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Walk-only settlement tolerates missing entries. Ledger settlement requires a complete, inode-deduplicated count. */
export function allocatedTreeBytes(path: string, links?: Map<string, {remaining: bigint; bytes: number}>): number | null {
  try {
    const stat = lstatSync(path, {bigint: true});
    if (stat.isSymbolicLink()) return 0;
    let total = Number(stat.blocks * 512n);
    if (!stat.isDirectory()) {
      if (links && stat.nlink > 1n) {
        const inode = `${stat.dev}:${stat.ino}`;
        const seen = links.get(inode);
        if (seen) {
          seen.remaining--;
          if (seen.remaining === 0n) links.delete(inode);
          return 0;
        }
        links.set(inode, {remaining: stat.nlink - 1n, bytes: total});
      }
      return total;
    }
    for (const entry of readdirSync(path)) {
      const bytes = allocatedTreeBytes(join(path, entry), links);
      if (bytes === null && links) return null;
      total += bytes ?? 0;
    }
    return total;
  } catch {
    return null;
  }
}
