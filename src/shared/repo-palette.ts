/**
 * The six-swatch identity palette for repository groups (`src/web/lib/repo-color.ts`).
 *
 * Browser-safe and dependency-free so both server and dashboard read one source of truth
 * without importing web code into `src/shared/`.
 *
 * Work streams maintain their own expanded 18-color palette (`WORK_STREAM_COLORS` in
 * `src/shared/work-stream.ts`) that preserves all six entries here so existing work streams
 * keep their colors without reshuffling derived repository hashes.
 *
 * Every entry is at least 30 degrees of hue from every other (`test/repo-color.test.ts` pins
 * the spacing and stability). Append or reorder only with full awareness of derived repository
 * hashes.
 */
export const REPO_PALETTE = [
  "#e0714a", // coral
  "#b9c33a", // lime
  "#19b3b8", // cyan
  "#7b7ef0", // indigo
  "#cc66e0", // orchid
  "#ee6392", // rose
] as const;

export type RepoPaletteColor = (typeof REPO_PALETTE)[number];
