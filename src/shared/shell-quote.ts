/**
 * One shell word: left bare when it is plainly safe, else single-quoted, so a path with spaces stays
 * one argument in a command a person copies.
 */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_/.:@%+=,~-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'";
}
