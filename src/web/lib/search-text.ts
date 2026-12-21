const QUOTE_CHARS = new Set(['"', "\u201c", "\u201d"]);

export interface SearchMatchRange {
  /** Inclusive UTF-16 start offset in the original text. */
  start: number;
  /** Exclusive UTF-16 end offset in the original text. */
  end: number;
}

interface NormalizedSearchText {
  /** Whitespace runs collapsed to a single space, lowercased. */
  text: string;
  /** Inclusive original UTF-16 start offset for each index in `text`. */
  starts: number[];
  /** Exclusive original UTF-16 end offset for each index in `text`. */
  ends: number[];
}

/**
 * Collapse whitespace runs to a single space and lowercase the text, optionally recording the
 * original UTF-16 `[start, end)` span for every normalized code unit.
 *
 * This is the single normalization shared by query parsing, filtering, excerpt lookup, and
 * highlighting. Lowercasing runs per non-whitespace word so context-sensitive Unicode case
 * folding (such as Greek final sigma) matches `String.prototype.toLowerCase()`, while
 * per-code-point length alignment preserves exact source offsets even when a character expands
 * on lowercasing (such as Turkish `İ` -> `i\u0307`) or uses a surrogate pair.
 */
function normalizeSearchText(source: string): string;
function normalizeSearchText(source: string, withOffsets: true): NormalizedSearchText;
function normalizeSearchText(source: string, withOffsets = false): string | NormalizedSearchText {
  let text = "";
  const starts: number[] | null = withOffsets ? [] : null;
  const ends: number[] | null = withOffsets ? [] : null;

  for (let i = 0; i < source.length; ) {
    if (/\s/.test(source[i]!)) {
      const runStart = i;
      while (i < source.length && /\s/.test(source[i]!)) i += 1;
      text += " ";
      if (starts && ends) {
        starts.push(runStart);
        ends.push(i);
      }
      continue;
    }

    const runStart = i;
    while (i < source.length && !/\s/.test(source[i]!)) i += 1;
    const loweredRun = source.slice(runStart, i).toLowerCase();
    text += loweredRun;

    if (starts && ends) {
      for (let pos = runStart; pos < i; ) {
        const cp = source.codePointAt(pos)!;
        const rawLen = cp > 0xffff ? 2 : 1;
        const loweredLen = source.slice(pos, pos + rawLen).toLowerCase().length;
        for (let k = 0; k < loweredLen; k += 1) {
          starts.push(pos);
          ends.push(pos + rawLen);
        }
        pos += rawLen;
      }
    }
  }

  return starts && ends ? { text, starts, ends } : text;
}

/**
 * Parse a free-text search query into normalized, lowercase terms:
 *
 *  - Unquoted text splits on whitespace, so `auth codex` yields `["auth", "codex"]`.
 *  - Text inside double quotes (`"Multiple words"`, including curly quotes) stays one phrase
 *    term with internal whitespace collapsed to single spaces and outer whitespace trimmed,
 *    so `"Multiple words" codex` yields `["multiple words", "codex"]`.
 *  - An unclosed trailing quote still yields the phrase typed so far so live search narrows
 *    smoothly while typing without dropping every card on the opening quote.
 *  - Empty or whitespace-only quoted segments (`""`, `"   "`) are ignored.
 *  - Single quotes are ordinary characters so apostrophes (`don't`, `user's`) keep working.
 */
export function parseSearchTerms(query: string): string[] {
  const terms: string[] = [];
  let current = "";
  let inQuote = false;

  const flush = (): void => {
    const normalized = normalizeSearchText(current).trim();
    if (normalized !== "") terms.push(normalized);
    current = "";
  };

  for (const ch of query) {
    if (QUOTE_CHARS.has(ch)) {
      flush();
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && /\s/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
  }
  flush();
  return terms;
}

/**
 * Find every occurrence of every parsed search term in `source`, returning original UTF-16
 * `[start, end)` ranges. Uses the same whitespace-collapsed, lowercased normalization as
 * `matchesEveryWord`, so filtering and highlighting always agree (including overlapping phrase
 * matches, collapsed whitespace runs, and Unicode case-folding expansions like `İ`).
 */
export function findSearchMatches(source: string, query: string): SearchMatchRange[] {
  const terms = parseSearchTerms(query);
  if (terms.length === 0 || source === "") return [];
  const normalized = normalizeSearchText(source, true);
  const ranges: SearchMatchRange[] = [];
  for (const term of terms) {
    for (
      let at = normalized.text.indexOf(term);
      at !== -1;
      at = normalized.text.indexOf(term, at + 1)
    ) {
      ranges.push({
        start: normalized.starts[at]!,
        end: normalized.ends[at + term.length - 1]!,
      });
    }
  }
  return ranges;
}

/**
 * Find the earliest match in `source` among parsed search terms from `query` that do not
 * already match `coveredBy`, returning its original UTF-16 `[start, end)` range in `source`,
 * or null when every term is already covered or none appear in `source`.
 */
export function findUncoveredSearchMatch(
  source: string,
  coveredBy: string,
  query: string,
): SearchMatchRange | null {
  const terms = parseSearchTerms(query);
  if (terms.length === 0 || source === "") return null;
  const covered = normalizeSearchText(coveredBy);
  const missing = terms.filter((term) => !covered.includes(term));
  if (missing.length === 0) return null;
  const normalized = normalizeSearchText(source, true);
  let bestAt = -1;
  let bestLen = 0;
  for (const candidate of missing) {
    const found = normalized.text.indexOf(candidate);
    if (found !== -1 && (bestAt === -1 || found < bestAt)) {
      bestAt = found;
      bestLen = candidate.length;
    }
  }
  if (bestAt === -1) return null;
  return {
    start: normalized.starts[bestAt]!,
    end: normalized.ends[bestAt + bestLen - 1]!,
  };
}

/**
 * The one free-text rule every card search uses: every parsed term (each unquoted word and
 * each double-quoted phrase) must appear, case-insensitively, inside at least one of the
 * card's searchable fields.
 *
 * Each term is checked against each field individually (with internal whitespace collapsed to
 * single spaces) so an unquoted word can match one field while the next matches another, a
 * quoted phrase matches line-wrapped prose inside a field (like task intent), and no term
 * can ever match across the seam between two separate fields.
 */
export function matchesEveryWord(
  fields: readonly (string | null | undefined)[],
  query: string,
): boolean {
  const terms = parseSearchTerms(query);
  if (terms.length === 0) return true;
  const normalized = fields
    .filter((field): field is string => typeof field === "string" && field !== "")
    .map((field) => normalizeSearchText(field));
  return terms.every((term) => normalized.some((field) => field.includes(term)));
}

/** The last path segment of a repository or checkout root, which is the name a person knows it by. */
export function pathLeaf(root: string): string {
  return root.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? root;
}
