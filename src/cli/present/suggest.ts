/**
 * The one "did you mean" rule. A suggestion names the candidate nearest a mistyped word when it is
 * near enough to be a typo of it, and is only ever words for a person to read: nothing is run or
 * accepted because it was suggested. Command names, flag names and named options all use it.
 */

/** Edit distance between two strings (insert, delete, substitute). */
export function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]!;
      row[j] = Math.min(above + 1, row[j - 1]! + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length]!;
}

/**
 * The item nearest `input` by any of its `names`, when it is near enough to be a typo of it. A word
 * that is the start of a name (`work` for `workflows`) is also near: it reads as an unfinished
 * word. It is only suggested, never accepted.
 */
export function nearest<T>(input: string, items: readonly T[], names: (item: T) => readonly string[]): T | null {
  const wanted = input.toLowerCase();
  let best: { item: T; score: number } | null = null;
  for (const item of items) {
    for (const raw of names(item)) {
      const name = raw.toLowerCase();
      const score = wanted.length >= 2 && name.startsWith(wanted) ? 1 : distance(wanted, name);
      if (best === null || score < best.score) best = { item, score };
    }
  }
  return best !== null && best.score <= Math.max(2, Math.floor(wanted.length / 3)) ? best.item : null;
}
