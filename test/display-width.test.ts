import assert from "node:assert/strict";
import test from "node:test";
import { clipToWidth, displayWidth, terminalSafe } from "../src/shared/display-width.ts";

// Terminal columns by grapheme (src/shared/display-width.ts), which the agent setup line uses to
// stay within 72 columns whatever the repository is called.

test("narrow, wide, emoji and zero-width text take the columns a terminal draws", () => {
  assert.equal(displayWidth("mission-control"), 15);
  assert.equal(displayWidth("ミッション"), 10);
  assert.equal(displayWidth("数据"), 4);
  assert.equal(displayWidth("한국어"), 6);
  assert.equal(displayWidth("ＡＢ"), 4, "fullwidth forms");
  assert.equal(displayWidth("\u2329\u232A"), 4, "the wide angle brackets are East Asian Wide");
  assert.equal(displayWidth("🚀"), 2);
  assert.equal(displayWidth("👩‍💻"), 2, "a joined emoji sequence is one grapheme");
  assert.equal(displayWidth("🇯🇵"), 2, "a flag");
  assert.equal(displayWidth("❤️"), 2, "a text-default emoji asked for as an emoji");
  // Written as escapes, so the source cannot be normalized into the precomposed U+00E9.
  assert.equal(displayWidth("\u00E9"), 1, "a precomposed letter is one column");
  assert.equal(displayWidth("e\u0301"), 1, "a letter with a decomposed combining accent is one column");
  assert.equal(displayWidth("\u0301"), 0, "a combining mark on its own takes no column");
  assert.equal(displayWidth("\u200B"), 0, "a zero-width space takes no column");
  assert.equal(displayWidth("a\u0301\u0302b"), 2, "stacked marks add nothing to their letter");
  assert.equal(displayWidth("·…"), 2);
  assert.equal(displayWidth(""), 0);
});

test("clipping keeps whole graphemes within the width, ellipsis included", () => {
  assert.equal(clipToWidth("short", 10), "short");
  assert.equal(clipToWidth("abcdefghij", 5), "abcd…");
  assert.equal(clipToWidth("数据平台服务", 6), "数据…", "a wide character that would pass the width is left out");
  assert.equal(displayWidth(clipToWidth("数据平台服务", 6)), 5);
  assert.equal(clipToWidth("👩‍💻👩‍💻👩‍💻", 4), "👩‍💻…", "a joined sequence is never split");
  assert.equal(clipToWidth("\u00E9\u00E9\u00E9\u00E9", 3), "\u00E9\u00E9…", "a precomposed accent clips like any letter");
  // Decomposed: each grapheme is two code points. Clipping keeps each letter with its mark and
  // never cuts between them.
  const decomposed = "e\u0301".repeat(4);
  assert.equal(clipToWidth(decomposed, 3), "e\u0301e\u0301…", "an accent stays with its letter");
  assert.equal(displayWidth(clipToWidth(decomposed, 3)), 3);
  assert.equal(clipToWidth(decomposed, 4), decomposed, "four columns of accented letters fit four columns");
  assert.equal(clipToWidth("abc", 0), "");
});

test("terminalSafe writes out controls and bidirectional overrides, and keeps everything else", () => {
  assert.equal(terminalSafe("a\tb\nc\rd"), "a\\tb\\nc\\rd");
  assert.equal(terminalSafe("\u001b[31m"), "\\u001b[31m");
  assert.equal(terminalSafe("\u0085\u202Eabc\u2069"), "\\u0085\\u202eabc\\u2069");
  assert.equal(terminalSafe("👩‍💻 é 数据 ❤️"), "👩‍💻 é 数据 ❤️", "joiners, accents, wide text and emoji are kept");
  assert.equal(terminalSafe("mission-control"), "mission-control");
});
