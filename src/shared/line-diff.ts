// A line differ for two short texts, such as two versions of a session's intent.
//
// Pure and browser-safe. It is a longest-common-subsequence walk over lines, which is
// quadratic in the line count: fine for an intent (capped at INTENT_MAX characters), not
// meant for a file diff, which has its own patch parser in `src/web/lib/diff.ts`.

export type LineDiffKind = "kept" | "added" | "removed";

export interface LineDiffRow {
  kind: LineDiffKind;
  text: string;
}

/** Splits on newlines, treating a CRLF pair as one break and dropping a single trailing one. */
function linesOf(text: string): string[] {
  if (text === "") return [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * The rows that turn `before` into `after`, in reading order.
 *
 * Within a changed run, removed lines come before the lines that replace them, so the
 * output reads as "this went, this came" rather than interleaving the two.
 */
export function lineDiff(before: string, after: string): LineDiffRow[] {
  const a = linesOf(before);
  const b = linesOf(after);
  // lcs[i * width + j] is the common-subsequence length of a[i..] and b[j..].
  const width = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * width);
  const at = (i: number, j: number): number => lcs[i * width + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const rows: LineDiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const left = a[i];
    const right = b[j];
    if (left !== undefined && right !== undefined && left === right) {
      rows.push({ kind: "kept", text: left });
      i++;
      j++;
    } else if (left !== undefined && (right === undefined || at(i + 1, j) >= at(i, j + 1))) {
      rows.push({ kind: "removed", text: left });
      i++;
    } else {
      rows.push({ kind: "added", text: right ?? "" });
      j++;
    }
  }
  return rows;
}
