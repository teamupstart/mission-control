/** As many phrases as the live transcript remembers. A listener rarely has more than two unfinished. */
const MAX_PHRASES = 100;
/**
 * How long an open phrase counts as being heard after its last report. It covers a pause and the final
 * decode, and puts the voice indicator out when a listener stops without finishing its phrase.
 */
export const WAKE_PHRASE_HEARD_MS = 15_000;

/**
 * Which unfinished phrases have had the wake word. Any other phrase is undecided. A phrase is named by
 * its listener, its capture grant without the timing suffix, and its speech start, so a countdown that
 * retimes the listener mid-phrase does not lose it. An open phrase stays open until it finishes: a
 * later decode can lose the word again, and a long phrase stops reporting its first words. Only the
 * reading the voice indicator shows, `heardUntil`, runs out.
 */
export class WakePhrases {
  /** The words after the wake word, as last heard, and when the phrase was last reported, by phrase. */
  private readonly phrases = new Map<string, { words: string; at: number }>();

  open(phrase: string, words: string, now: number): void {
    this.phrases.delete(phrase);
    this.phrases.set(phrase, { words, at: now });
    if (this.phrases.size > MAX_PHRASES) this.phrases.delete(this.phrases.keys().next().value!);
  }

  /** The words after the wake word so far, or undefined while the phrase is undecided. */
  words(phrase: string): string | undefined {
    return this.phrases.get(phrase)?.words;
  }

  /** An open phrase is still being spoken, though this report had no words to match. */
  keep(phrase: string, now: number): void {
    const open = this.phrases.get(phrase);
    if (open) open.at = now;
  }

  /** When the last open phrase stops counting as heard, or null when none counts at `now`. */
  heardUntil(now: number): number | null {
    const until = Math.max(...[...this.phrases.values()].map(({ at }) => at + WAKE_PHRASE_HEARD_MS));
    return until > now ? until : null;
  }

  finish(phrase: string): void {
    this.phrases.delete(phrase);
  }

  clear(): void {
    this.phrases.clear();
  }
}
