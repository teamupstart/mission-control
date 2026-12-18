/**
 * Natural names for choices: how a person or Claude says an agent or a model ("codex",
 * "gpt 6.2 sol") matched against the stable id or the label it ships under ("gpt-6.2-sol").
 * Case, spaces, hyphens and underscores do not count; nothing else is forgiven, so there is no
 * prefix or fuzzy matching and a name never lands on a choice by accident. Browser safe.
 */

/** The comparison key of a name: lower case, with spaces, hyphens and underscores removed. */
export function naturalKey(name: string): string {
  return name.toLowerCase().replace(/[\s_-]+/g, "");
}

export type NaturalMatch<T> = { kind: "one"; item: T } | { kind: "none" } | { kind: "many"; items: T[] };

/**
 * The one choice `wanted` names, comparing every name each choice answers to (its id and its
 * label). An exact id match wins outright. Otherwise two or more choices that share the key are
 * ambiguous: the caller refuses and lists them, never picks the first.
 */
export function matchNaturalName<T>(wanted: string, choices: readonly T[], namesOf: (choice: T) => readonly string[]): NaturalMatch<T> {
  const text = wanted.trim();
  const exact = choices.filter((choice) => namesOf(choice)[0] === text);
  if (exact.length === 1) return { kind: "one", item: exact[0]! };
  const key = naturalKey(text);
  if (key === "") return { kind: "none" };
  const found = choices.filter((choice) => namesOf(choice).some((name) => naturalKey(name) === key));
  if (found.length === 1) return { kind: "one", item: found[0]! };
  return found.length === 0 ? { kind: "none" } : { kind: "many", items: found };
}
