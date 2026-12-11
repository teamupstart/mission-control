import assert from "node:assert/strict";
import test from "node:test";
import { lineDiff } from "../src/shared/line-diff.ts";

// The Intent tab's Diff (docs/plans/editable-intent, phase 1): kept, added and removed lines.

const rows = (before: string, after: string) => lineDiff(before, after).map((r) => `${r.kind[0]} ${r.text}`);

test("an unchanged text is all kept, and an empty side is all added or all removed", () => {
  assert.deepEqual(rows("a\nb", "a\nb"), ["k a", "k b"]);
  assert.deepEqual(rows("", "a\nb"), ["a a", "a b"]);
  assert.deepEqual(rows("a\nb", ""), ["r a", "r b"]);
  assert.deepEqual(rows("", ""), []);
});

test("a changed line reads as removed then added, between the kept ones", () => {
  assert.deepEqual(rows("Ship the parser\nAdd tests\nUpdate docs", "Ship the parser\nAdd e2e tests\nUpdate docs"), [
    "k Ship the parser", "r Add tests", "a Add e2e tests", "k Update docs",
  ]);
});

test("CRLF and a trailing newline do not count as changes", () => {
  assert.deepEqual(rows("a\r\nb\r\n", "a\nb"), ["k a", "k b"]);
});
