/**
 * The six-swatch identity palette shared by repository groups (`src/web/lib/repo-color.ts`)
 * and Work streams (`src/shared/work-stream.ts`).
 *
 * Browser-safe and dependency-free so both server validation and dashboard rendering read one
 * source of truth without importing web code into `src/shared/`.
 *
 * Every entry is at least 30 degrees of hue from every other (`test/repo-color.test.ts` pins
 * the spacing and stability). Append or reorder only with full awareness of persisted work
 * stream colors and derived repository hashes.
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
