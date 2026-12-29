import {
  STORAGE_OTHER_ENTRIES_LIMIT,
  storageCategoriesFor,
  type MeasuredStorageCategoryId,
  type StorageCategoryId,
  type StorageOtherEntry,
} from "@shared/storage-health.ts";

/**
 * Add one unit's bytes to the top-level entry of the state directory it belongs to. The state
 * directory's own share belongs to no entry: `expandedCategories` lists it as what is left over.
 */
export function addOtherBytes(entries: Map<string, number>, key: string, bytes: number) {
  const name = key.split("/", 1)[0]!;
  if (!name || bytes <= 0) return;
  entries.set(name, (entries.get(name) ?? 0) + bytes);
}

/**
 * The categories and Everything else breakdown shown while `worktree-evidence-cleanup` is on.
 *
 * Measurements are always counted and saved in the eight categories every daemon reads, and this
 * splits the saved `other` figure by the entries known to be inside it. So turning the flag on or
 * off needs no walk, and a rollback finds nothing saved that an older daemon would refuse.
 *
 * Nothing is moved that `other` does not hold: the categories keep adding up to the total even
 * when an entry changed size during the walk that measured it.
 */
export function expandedCategories(
  measured: ReadonlyArray<{ id: MeasuredStorageCategoryId; bytes: number }>,
  otherBytes: ReadonlyMap<string, number>,
): { categories: Array<{ id: StorageCategoryId; bytes: number }>; otherEntries: StorageOtherEntry[] } {
  const shown = storageCategoriesFor(true);
  const sizes = new Map<StorageCategoryId, number>(measured.map(({ id, bytes }) => [id, bytes]));
  let left = sizes.get("other") ?? 0;
  const entries: StorageOtherEntry[] = [];
  for (const [key, bytes] of otherBytes) {
    const owner = shown.find((category) => category.roots.includes(key));
    if (!owner) {
      entries.push({ key, bytes });
      continue;
    }
    const moved = Math.min(left, bytes);
    left -= moved;
    sizes.set(owner.id, (sizes.get(owner.id) ?? 0) + moved);
  }
  sizes.set("other", left);
  // Whatever the named entries do not account for: loose files a plain walk only counts together,
  // and the state directory's own blocks.
  const loose = left - entries.reduce((sum, entry) => sum + entry.bytes, 0);
  // A measurement saved before entries were kept names none, so it has no breakdown to list.
  if (loose > 0 && otherBytes.size > 0) entries.push({ key: "", bytes: loose });
  return {
    categories: shown.map(({ id }) => ({ id, bytes: sizes.get(id) ?? 0 })),
    otherEntries: entries.filter((entry) => entry.bytes > 0)
      .sort((a, b) => b.bytes - a.bytes || a.key.localeCompare(b.key))
      .slice(0, STORAGE_OTHER_ENTRIES_LIMIT),
  };
}
