/**
 * Named options match by stable slug or exact display name, in any letter case, never by prefix or
 * a fuzzy guess. A miss names the closest choice and lists every valid one, so the operator can fix
 * the command in one read. Every command that takes a kind, a provider, a state or the like goes
 * through `matchChoice`.
 */

export interface Choice<T extends string = string> {
  /** The stable value the daemon and `--json` carry. */
  slug: T;
  /** What a person reads; also accepted as input. */
  label: string;
}

export type ChoiceMatch<T extends string> = { ok: true; slug: T } | { ok: false; message: string };

function distance(a: string, b: string): number {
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

/** The choice whose slug or label is nearest `input`, when one is near enough to be a typo of it. */
function nearest<T extends string>(input: string, choices: readonly Choice<T>[]): Choice<T> | null {
  let best: { choice: Choice<T>; score: number } | null = null;
  for (const choice of choices) {
    const score = Math.min(distance(input, choice.slug.toLowerCase()), distance(input, choice.label.toLowerCase()));
    if (best === null || score < best.score) best = { choice, score };
  }
  return best !== null && best.score <= Math.max(2, Math.floor(input.length / 3)) ? best.choice : null;
}

/** Matches `input` against `choices`; `noun` names the option in the message, such as `state`. */
export function matchChoice<T extends string>(noun: string, input: string, choices: readonly Choice<T>[]): ChoiceMatch<T> {
  const wanted = input.trim().toLowerCase();
  const hit = choices.find((c) => c.slug.toLowerCase() === wanted || c.label.toLowerCase() === wanted);
  if (hit) return { ok: true, slug: hit.slug };
  const close = nearest(wanted, choices);
  const hint = close ? ` Did you mean ${close.slug}?` : "";
  return { ok: false, message: `unknown ${noun} ${input}.${hint} Valid ${noun}s: ${choices.map((c) => c.slug).join(", ")}` };
}
