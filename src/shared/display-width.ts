/**
 * How many terminal columns text takes, and how to clip it to a width, measured by grapheme the
 * way a terminal draws it (Unicode East Asian Width, as `wcwidth` implementations apply it):
 *
 * - A wide or fullwidth character (CJK ideographs, kana, Hangul syllables, fullwidth forms) and an
 *   emoji shown as an emoji take two columns.
 * - Combining marks, format characters (the zero-width joiner among them), variation selectors and
 *   control characters take none.
 * - Everything else takes one.
 *
 * A grapheme is measured as one unit, so an emoji sequence joined by U+200D, a flag or a letter
 * with its combining accent is never split and counts as what a terminal draws. Control
 * characters count as none here because a terminal does not draw them; text that may hold them
 * goes through `terminalSafe` first. Browser safe: no `node:` imports.
 */

/** Ranges of East Asian Wide (W) and Fullwidth (F) code points that are not emoji. */
const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f], // Hangul Jamo initial consonants
  [0x2329, 0x232a], // Left- and right-pointing angle brackets
  [0x2e80, 0x303e], // CJK radicals, Kangxi radicals, ideographic description, CJK symbols and punctuation
  [0x3041, 0x33ff], // Hiragana, Katakana, Bopomofo, Hangul compatibility Jamo, Kanbun, CJK strokes, enclosed CJK, CJK compatibility
  [0x3400, 0x4dbf], // CJK unified ideographs extension A
  [0x4e00, 0x9fff], // CJK unified ideographs
  [0xa000, 0xa4cf], // Yi syllables and radicals
  [0xa960, 0xa97f], // Hangul Jamo extended A
  [0xac00, 0xd7a3], // Hangul syllables
  [0xf900, 0xfaff], // CJK compatibility ideographs
  [0xfe10, 0xfe19], // Vertical forms
  [0xfe30, 0xfe6f], // CJK compatibility forms, small form variants
  [0xff00, 0xff60], // Fullwidth forms
  [0xffe0, 0xffe6], // Fullwidth signs
  [0x16fe0, 0x18cff], // Ideographic symbols, Tangut, Khitan
  [0x1b000, 0x1b2ff], // Kana supplement and extensions, Nushu
  [0x20000, 0x2fffd], // CJK unified ideographs extensions B to F, compatibility supplement
  [0x30000, 0x3fffd], // CJK unified ideographs extensions G and H
];

const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}\p{Cc}]$/u;
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;
const VARIATION_SELECTOR_16 = "️";
const REGIONAL_INDICATOR = /^\p{Regional_Indicator}/u;

function wideCodePoint(codePoint: number): boolean {
  for (const [low, high] of WIDE_RANGES) {
    if (codePoint < low) return false;
    if (codePoint <= high) return true;
  }
  return false;
}

let segmenter: Intl.Segmenter | undefined;

/** The graphemes of `text`, in order. */
function graphemes(text: string): string[] {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return Array.from(segmenter.segment(text), (part) => part.segment);
}

/** The columns one grapheme takes: 0, 1 or 2. */
function graphemeWidth(grapheme: string): number {
  // An emoji shown as one: emoji presentation by default, a text-default emoji asked for as an
  // emoji (U+FE0F), or a flag (a pair of regional indicators).
  if (EMOJI_PRESENTATION.test(grapheme) || grapheme.includes(VARIATION_SELECTOR_16) || REGIONAL_INDICATOR.test(grapheme)) return 2;
  let width = 0;
  for (const char of grapheme) {
    if (ZERO_WIDTH.test(char)) continue;
    width = Math.max(width, wideCodePoint(char.codePointAt(0)!) ? 2 : 1);
  }
  return width;
}

/**
 * Characters a terminal acts on instead of drawing: C0 and C1 controls (a tab, a newline, an
 * escape that starts a terminal sequence) and the bidirectional controls that reorder what follows.
 */
const TERMINAL_UNSAFE = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
const NAMED_ESCAPES: Record<string, string> = { "\t": "\\t", "\n": "\\n", "\r": "\\r" };

/**
 * `text` with every character a terminal would act on written out as a visible escape: `\t`,
 * `\n` and `\r` by name, anything else as `\uXXXX`. The result draws on one row, exactly as
 * wide as `displayWidth` says, so text from outside (a directory name, say) can be measured and
 * clipped safely. Everything else, emoji joiners and combining marks included, is kept.
 */
export function terminalSafe(text: string): string {
  return text.replace(TERMINAL_UNSAFE, (char) =>
    NAMED_ESCAPES[char] ?? `\\u${char.codePointAt(0)!.toString(16).padStart(4, "0")}`);
}

/** How many terminal columns `text` takes. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const grapheme of graphemes(text)) width += graphemeWidth(grapheme);
  return width;
}

/**
 * `text` within `max` columns: unchanged when it fits, otherwise its longest grapheme prefix that
 * fits beside a one-column `…`. Never splits a grapheme, so a clipped line may be one column
 * short of `max` when the next character is wide.
 */
export function clipToWidth(text: string, max: number): string {
  if (displayWidth(text) <= max) return text;
  if (max <= 0) return "";
  let kept = "";
  let width = 0;
  for (const grapheme of graphemes(text)) {
    const next = graphemeWidth(grapheme);
    if (width + next > max - 1) break;
    kept += grapheme;
    width += next;
  }
  return `${kept}…`;
}
