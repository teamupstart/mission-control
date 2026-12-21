import { nearest } from "./suggest.ts";

/**
 * Named options match by stable slug or exact display name, in any letter case, never by prefix or
 * a fuzzy guess. A miss says what was not found, names the closest choice and lists every valid
 * one, or the `mctl get` command that lists them when there are many. Every command that takes a
 * kind, a provider, a model, a workflow or the like goes through `matchChoice`.
 */

export interface Choice<T extends string = string> {
  /** The stable value the daemon and `--json` carry. */
  slug: T;
  /** What a person reads; also accepted as input. */
  label: string;
}

export type ChoiceMatch<C extends Choice> =
  | { ok: true; slug: C["slug"]; choice: C }
  | { ok: false; message: string };

export interface MatchOptions {
  /** The command that lists every choice, such as `mctl get models`; named when there are many. */
  listCommand?: string;
  /** More choices than this are not spelled out in the message. */
  manyAfter?: number;
  /** Words after the noun that say where the choices are scoped, such as `for Codex`. */
  scope?: string;
  /** Slugs once handed out for items no longer listed. Typing one is refused, never matched by name. */
  retired?: readonly string[];
}

/** The most choices a message spells out before it points at the listing command instead. */
export const SPELLED_OUT_CHOICES = 6;

/** Matches `input` against `choices`; `noun` names the option in the message, such as `state`. */
export function matchChoice<C extends Choice>(
  noun: string,
  input: string,
  choices: readonly C[],
  options: MatchOptions = {},
): ChoiceMatch<C> {
  const wanted = input.trim().toLowerCase();
  // A slug names one item, so a unique slug match wins. Otherwise the display name decides, and a
  // name two items share is ambiguous: it is never resolved to whichever item is listed first.
  const bySlug = choices.filter((c) => c.slug.toLowerCase() === wanted);
  // A slug an item once held stays that item's: after it left, the same name on a new item is not it.
  if (bySlug.length === 0 && options.retired?.some((slug) => slug.toLowerCase() === wanted)) {
    return {
      ok: false,
      message: `${noun} ${input} was the slug of an item that is no longer listed, so it is not matched to another item by name. Run \`${options.listCommand ?? "mctl get"}\` for the current slugs.`,
    };
  }
  const matches = bySlug.length === 1 ? bySlug : choices.filter((c) => c.slug.toLowerCase() === wanted || c.label.toLowerCase() === wanted);
  if (matches.length === 1) return { ok: true, slug: matches[0]!.slug, choice: matches[0]! };
  if (matches.length > 1) {
    const slugs = matches.map((c) => c.slug).join(", ");
    return { ok: false, message: `${noun} ${input} names ${matches.length} items. Use a slug: ${slugs}` };
  }
  const close = nearest(wanted, choices, (c) => [c.slug, c.label]);
  const hint = close ? ` Did you mean ${close.slug}?` : "";
  const scope = options.scope ? ` ${options.scope}` : "";
  const many = choices.length > (options.manyAfter ?? SPELLED_OUT_CHOICES) && options.listCommand !== undefined;
  const valid = many
    ? ` Run \`${options.listCommand}\` to list them.`
    : choices.length === 0
      ? ` There are no ${noun}s${scope} to choose from.`
      : ` Valid ${noun}s${scope}: ${choices.map((c) => c.slug).join(", ")}`;
  return { ok: false, message: `unknown ${noun} ${input}${scope}.${hint}${valid}` };
}
