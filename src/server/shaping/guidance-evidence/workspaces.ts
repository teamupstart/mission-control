/**
 * Workspace members, resolved against the tracked tree only. A declaration (`packages/*`, `apps/**`,
 * `services/api`) is matched segment by segment against directory names taken from the tracked
 * path list. No pattern becomes a regular expression and no filesystem is consulted, so a hostile
 * declaration cannot backtrack and a member can only be a directory that git tracks.
 */

/** Members one collection resolves, in total. */
export const MEMBER_LIMIT = 128;
/** Rounds of nested declarations followed: a member's own declarations are read once per round. */
export const MEMBER_ROUNDS = 3;

/** `*` and `?` inside one segment, with a two-pointer match that is linear for any input. */
function segmentMatches(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) { p++; t++; }
    else if (p < pattern.length && pattern[p] === "*") { star = p++; mark = t; }
    else if (star !== -1) { p = star + 1; t = ++mark; }
    else return false;
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

/** Whole-path match where a `**` segment spans zero or more directories. */
export function pathMatches(pattern: readonly string[], segments: readonly string[]): boolean {
  // memo[i][j]: pattern[i..] matches segments[j..]. Filled once, so `**` runs cost no more than a product.
  const memo = new Map<number, boolean>();
  const go = (i: number, j: number): boolean => {
    const key = i * (segments.length + 1) + j;
    const known = memo.get(key);
    if (known !== undefined) return known;
    let result: boolean;
    if (i === pattern.length) result = j === segments.length;
    else if (pattern[i] === "**") result = go(i + 1, j) || (j < segments.length && go(i, j + 1));
    else result = j < segments.length && segmentMatches(pattern[i]!, segments[j]!) && go(i + 1, j + 1);
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
}

export interface WorkspaceDeclaration {
  /** The directory of the manifest that declared it, `.` for the root. */
  base: string;
  /** Raw patterns; one starting with `!` excludes. */
  patterns: readonly string[];
}

export interface WorkspaceResolution {
  /** Member directories, sorted. */
  members: string[];
  /** Patterns that matched no tracked directory. */
  unresolved: number;
  /** More members matched than `MEMBER_LIMIT` allows. */
  limitReached: boolean;
}

function normalizePattern(raw: string): string[] | null {
  const trimmed = raw.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  if (trimmed === "" || trimmed === "." || trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\0")) return null;
  const parts = trimmed.split("/");
  if (parts.some((part) => part === ".." || part === "." || part === "")) return null;
  return parts;
}

/**
 * Resolve declarations. `directories` is every tracked directory; `manifestDirs` the ones holding a
 * manifest. A wildcard pattern matches manifest directories only (a `packages/*` folder with no
 * manifest is not a package); a literal one matches any tracked directory it names.
 */
export function resolveWorkspaces(
  declarations: readonly WorkspaceDeclaration[],
  directories: ReadonlySet<string>,
  manifestDirs: ReadonlySet<string>,
  already: ReadonlySet<string> = new Set(),
): WorkspaceResolution {
  const members = new Set<string>();
  let unresolved = 0;
  const candidates = [...manifestDirs].sort();
  for (const declaration of declarations) {
    const positive: string[][] = [];
    const negative: string[][] = [];
    for (const raw of declaration.patterns) {
      const negated = raw.trim().startsWith("!");
      const parts = normalizePattern(negated ? raw.trim().slice(1) : raw);
      if (parts) (negated ? negative : positive).push(parts);
    }
    const prefix = declaration.base === "." ? [] : declaration.base.split("/");
    const inScope = (dir: string): string[] | null => {
      const segments = dir.split("/");
      if (segments.length <= prefix.length || prefix.some((part, i) => segments[i] !== part)) return null;
      return segments.slice(prefix.length);
    };
    for (const pattern of positive) {
      const wildcard = pattern.some((part) => /[*?]/.test(part));
      let matched = 0;
      const pool = wildcard ? candidates : [pattern.length ? [...prefix, ...pattern].join("/") : ""];
      for (const dir of pool) {
        if (!wildcard && !directories.has(dir)) continue;
        const rel = inScope(dir);
        if (!rel || !pathMatches(pattern, rel)) continue;
        if (negative.some((exclude) => pathMatches(exclude, rel))) continue;
        matched++;
        members.add(dir);
      }
      if (matched === 0) unresolved++;
    }
  }
  const all = [...members].filter((dir) => !already.has(dir)).sort();
  const room = Math.max(0, MEMBER_LIMIT - already.size);
  return { members: all.slice(0, room), unresolved, limitReached: all.length > room };
}
