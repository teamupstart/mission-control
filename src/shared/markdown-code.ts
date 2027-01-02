// Markdown code that the text inside it cannot close early, for a command or a log tail that a
// person or a model reads and may copy.

/** A backtick run longer than any in `text`, at least `minimum` long, so `text` cannot close it. */
export function fenceFor(text: string, minimum = 3): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  return "`".repeat(Math.max(minimum, longest + 1));
}

/** Inline Markdown code that a backtick inside the command cannot end early. */
export function inlineCode(text: string): string {
  const fence = fenceFor(text, 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}
