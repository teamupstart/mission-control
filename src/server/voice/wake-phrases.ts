/** As many phrases as the live transcript remembers. A listener rarely has more than two unfinished. */
const MAX_PHRASES = 100;

/**
 * Which unfinished phrases have had the wake word. Any other phrase is undecided. A phrase is named by
 * its listener, its capture grant without the timing suffix, and its speech start, so a countdown that
 * retimes the listener mid-phrase does not lose it. An open phrase stays open until it finishes: a
 * later decode can lose the word again, and a long phrase stops reporting its first words.
 */
export class WakePhrases {
  /** The words after the wake word, as last heard, by phrase. */
  private readonly phrases = new Map<string, string>();

  open(phrase: string, words: string): void {
    this.phrases.delete(phrase);
    this.phrases.set(phrase, words);
    if (this.phrases.size > MAX_PHRASES) this.phrases.delete(this.phrases.keys().next().value!);
  }

  /** The words after the wake word so far, or undefined while the phrase is undecided. */
  words(phrase: string): string | undefined {
    return this.phrases.get(phrase);
  }

  finish(phrase: string): void {
    this.phrases.delete(phrase);
  }

  clear(): void {
    this.phrases.clear();
  }
}
