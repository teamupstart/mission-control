import { stripAnsi, type Style } from "./style.ts";

/**
 * Width-fitting tables. A cell is plain text plus an optional style; padding and truncation work
 * on the text's terminal display width, and the style wraps the padded cell, so colour never
 * changes a width. A row never wraps: when the table is wider than the terminal, flexible columns
 * lose width first (with an ellipsis), then ordinary fixed ones, then `keep` columns, and a line
 * that still does not fit is clipped. Cell text is made safe first: a control character never
 * reaches the terminal.
 */

export interface TableColumn {
  header: string;
  /** A flexible column may be truncated with an ellipsis to make the table fit. */
  flexible?: boolean;
  /** The narrowest a flexible column is cut to. Defaults to its header, at least 6. */
  minWidth?: number;
  /**
   * A column left out, rightmost first, when the columns that matter cannot show their values at
   * the terminal's width, rather than cutting every column to an ellipsis.
   */
  droppable?: boolean;
  /** A column that is cut only after every other column is at its floor, such as the needs-you marker. */
  keep?: boolean;
}

export interface TableCell {
  text: string;
  style?: Style;
}

export type TableRow = readonly (string | TableCell)[];

const GAP = "  ";
export const ELLIPSIS = "…";

const isControl = (cp: number): boolean => cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029;

/**
 * Text made safe to print in one table cell: a run of control characters (a newline, a tab, an
 * escape sequence's ESC) becomes one space, so a row stays one line and nothing a session or task
 * names itself can move the cursor or recolour the terminal.
 */
export function sanitizeCell(text: string): string {
  let out = "";
  for (const char of text) out += isControl(char.codePointAt(0)!) ? " " : char;
  return out.replace(/ {2,}/g, " ").trim();
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemes = (text: string): string[] => [...segmenter.segment(text)].map((s) => s.segment);

/** Whether a code point takes two terminal columns (East Asian Wide and Fullwidth, and emoji). */
function isWide(cp: number): boolean {
  return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff)
    || (cp >= 0x20000 && cp <= 0x3fffd) || (cp >= 0x1f1e6 && cp <= 0x1f1ff);
}

/** The columns one grapheme cluster takes: 2 when it starts with a wide character, else 1 (0 for a lone mark). */
function graphemeWidth(cluster: string): number {
  const cp = cluster.codePointAt(0)!;
  if (/^\p{M}$/u.test(cluster) || cp === 0x200b) return 0;
  return isWide(cp) || /\p{Extended_Pictographic}/u.test(cluster) ? 2 : 1;
}

/** The terminal display width of `text`, in columns. */
export function displayWidth(text: string): number {
  return graphemes(text).reduce((sum, g) => sum + graphemeWidth(g), 0);
}

/** `text` cut to at most `width` columns, ending in an ellipsis when it was cut. Never splits a grapheme cluster. */
export function truncate(text: string, width: number): string {
  if (width <= 0) return "";
  if (displayWidth(text) <= width) return text;
  if (width === 1) return ELLIPSIS;
  let out = "";
  let used = 0;
  for (const cluster of graphemes(text)) {
    const w = graphemeWidth(cluster);
    if (used + w > width - 1) break;
    out += cluster;
    used += w;
  }
  return out + ELLIPSIS;
}

/**
 * Chooses each column's width: its natural width, then reduced to fit `maxWidth`. In each pass the
 * widest eligible column is shaved first, one column at a time, so short columns keep their text.
 * Passes: flexible columns to their floor, then ordinary fixed columns, then `keep` columns.
 */
function fitWidths(columns: readonly TableColumn[], natural: number[], maxWidth: number | undefined): number[] {
  const widths = [...natural];
  if (maxWidth === undefined) return widths;
  const total = (): number => widths.reduce((sum, w) => sum + w, 0) + GAP.length * (widths.length - 1);
  const flexible = (c: TableColumn): boolean => c.flexible === true && c.keep !== true;
  // Each pass takes a class of column down to its own floor; the next pass goes further.
  const passes: { eligible: (c: TableColumn) => boolean; floor: (c: TableColumn, i: number) => number }[] = [
    { eligible: flexible, floor: (c, i) => Math.min(natural[i]!, c.minWidth ?? Math.max(6, c.header.length)) },
    { eligible: flexible, floor: () => 3 },
    { eligible: (c) => c.flexible !== true && c.keep !== true, floor: () => 1 },
    { eligible: (c) => c.keep === true, floor: () => 1 },
  ];
  passes.forEach(({ eligible, floor: floorOf }) => {
    while (total() > maxWidth) {
      let target = -1;
      for (let i = 0; i < widths.length; i++) {
        const column = columns[i]!;
        if (!eligible(column)) continue;
        if (widths[i]! <= floorOf(column, i)) continue;
        if (target === -1 || widths[i]! > widths[target]!) target = i;
      }
      if (target === -1) break;
      widths[target] = widths[target]! - 1;
    }
  });
  return widths;
}

export interface TableLayout {
  lines: string[];
  /** Headers of the droppable columns that were left out to fit. */
  dropped: string[];
}

export interface RenderTableOptions {
  /** The terminal width; absent means no limit. */
  maxWidth?: number | undefined;
  /** Style for the header row; absent leaves it plain. */
  headerStyle?: Style | undefined;
}

/** The narrowest a column reads usefully: its text for a fixed column, its floor for a flexible one. */
function comfortable(column: TableColumn, natural: number): number {
  return column.flexible ? Math.min(natural, column.minWidth ?? Math.max(6, column.header.length)) : natural;
}

/**
 * Renders a header and rows as lines (no trailing newline, no trailing spaces), and says which
 * droppable columns were left out. Droppable columns go rightmost first while the rest could not
 * show their values at `maxWidth`. Every line is at most `maxWidth` terminal columns wide once
 * escape sequences are removed.
 */
export function layoutTable(allColumns: readonly TableColumn[], allRows: readonly TableRow[], options: RenderTableOptions = {}): TableLayout {
  const cellOf = (row: TableRow, i: number): TableCell => {
    const cell = row[i] ?? "";
    const text = sanitizeCell(typeof cell === "string" ? cell : cell.text);
    return typeof cell === "string" ? { text } : { ...cell, text };
  };
  const naturalOf = (i: number): number => Math.max(displayWidth(allColumns[i]!.header), ...allRows.map((row) => displayWidth(cellOf(row, i).text)));
  const naturals = allColumns.map((_, i) => naturalOf(i));
  const kept = allColumns.map((_, i) => i);
  const dropped: string[] = [];
  if (options.maxWidth !== undefined) {
    const need = (): number => kept.reduce((sum, i) => sum + comfortable(allColumns[i]!, naturals[i]!), 0) + GAP.length * (kept.length - 1);
    while (need() > options.maxWidth) {
      const last = [...kept].reverse().find((i) => allColumns[i]!.droppable === true);
      if (last === undefined) break;
      kept.splice(kept.indexOf(last), 1);
      dropped.unshift(allColumns[last]!.header);
    }
  }
  const columns = kept.map((i) => allColumns[i]!);
  const cells: TableCell[][] = allRows.map((row) => kept.map((i) => cellOf(row, i)));
  const natural = kept.map((i) => naturals[i]!);
  const widths = fitWidths(columns, natural, options.maxWidth);

  const line = (parts: readonly { text: string; style?: Style | undefined }[]): string => {
    const drawn = parts.map((part, i) => {
      const clipped = truncate(part.text, widths[i]!);
      const pad = " ".repeat(Math.max(0, widths[i]! - displayWidth(clipped)));
      return (part.style && clipped !== "" ? part.style(clipped) : clipped) + pad;
    });
    const joined = drawn.join(GAP).replace(/\s+$/, "");
    return options.maxWidth !== undefined && displayWidth(stripAnsi(joined)) > options.maxWidth ? clip(joined, options.maxWidth) : joined;
  };

  return {
    lines: [line(columns.map((column) => ({ text: column.header, style: options.headerStyle }))), ...cells.map((row) => line(row))],
    dropped,
  };
}

/** The lines of `layoutTable`, for a caller that does not report dropped columns. */
export function renderTable(columns: readonly TableColumn[], rows: readonly TableRow[], options: RenderTableOptions = {}): string[] {
  return layoutTable(columns, rows, options).lines;
}

const ESC = String.fromCharCode(27);
const SEQUENCE = new RegExp("(" + ESC + "\\[[0-9;]*m)");

/** Cuts a possibly styled line to `width` display columns, resetting any style it cut inside. */
function clip(styled: string, width: number): string {
  if (!styled.includes(ESC)) return truncate(styled, width);
  let used = 0;
  let out = "";
  for (const token of styled.split(SEQUENCE)) {
    if (token.startsWith(ESC)) {
      out += token;
      continue;
    }
    for (const cluster of graphemes(token)) {
      const w = graphemeWidth(cluster);
      if (used + w > width) break;
      out += cluster;
      used += w;
    }
  }
  return out + ESC + "[0m";
}
