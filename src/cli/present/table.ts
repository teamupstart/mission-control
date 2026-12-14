import { stripAnsi, type Style } from "./style.ts";

/**
 * Width-fitting tables. A cell is plain text plus an optional style; padding and truncation work
 * on the plain text, and the style wraps the padded cell, so colour never changes a width. A row
 * never wraps: when the table is wider than the terminal, flexible columns lose width first (with
 * an ellipsis), then fixed ones, and a line that still does not fit is clipped.
 */

export interface TableColumn {
  header: string;
  /** A flexible column may be truncated with an ellipsis to make the table fit. */
  flexible?: boolean;
  /** The narrowest a flexible column is cut to. Defaults to its header, at least 6. */
  minWidth?: number;
}

export interface TableCell {
  text: string;
  style?: Style;
}

export type TableRow = readonly (string | TableCell)[];

const GAP = "  ";
export const ELLIPSIS = "…";

const length = (text: string): number => [...text].length;

/** `text` cut to `width` characters, ending in an ellipsis when it was cut. */
export function truncate(text: string, width: number): string {
  if (width <= 0) return "";
  const chars = [...text];
  if (chars.length <= width) return text;
  return width === 1 ? ELLIPSIS : chars.slice(0, width - 1).join("") + ELLIPSIS;
}

/**
 * Chooses each column's width: its natural width, then reduced to fit `maxWidth`. The widest
 * flexible column is shaved first, one character at a time, so short columns keep their text.
 * Fixed columns shrink only once every flexible one is at its floor.
 */
function fitWidths(columns: readonly TableColumn[], natural: number[], maxWidth: number | undefined): number[] {
  const widths = [...natural];
  if (maxWidth === undefined) return widths;
  const total = (): number => widths.reduce((sum, w) => sum + w, 0) + GAP.length * (widths.length - 1);
  for (const flexiblePass of [true, false]) {
    while (total() > maxWidth) {
      let target = -1;
      for (let i = 0; i < widths.length; i++) {
        const column = columns[i]!;
        if (flexiblePass && !column.flexible) continue;
        const floor = flexiblePass ? Math.min(natural[i]!, column.minWidth ?? Math.max(6, length(column.header))) : 1;
        if (widths[i]! <= floor) continue;
        if (target === -1 || widths[i]! > widths[target]!) target = i;
      }
      if (target === -1) break;
      widths[target] = widths[target]! - 1;
    }
  }
  return widths;
}

export interface RenderTableOptions {
  /** The terminal width; absent means no limit. */
  maxWidth?: number | undefined;
  /** Style for the header row; absent leaves it plain. */
  headerStyle?: Style | undefined;
}

/**
 * Renders a header and rows as lines (no trailing newline, no trailing spaces). Every line is at
 * most `maxWidth` characters wide once escape sequences are removed.
 */
export function renderTable(columns: readonly TableColumn[], rows: readonly TableRow[], options: RenderTableOptions = {}): string[] {
  const cells: TableCell[][] = rows.map((row) => columns.map((_, i) => {
    const cell = row[i] ?? "";
    return typeof cell === "string" ? { text: cell } : cell;
  }));
  const natural = columns.map((column, i) => Math.max(length(column.header), ...cells.map((row) => length(row[i]!.text))));
  const widths = fitWidths(columns, natural, options.maxWidth);

  const line = (parts: readonly { text: string; style?: Style | undefined }[]): string => {
    const drawn = parts.map((part, i) => {
      const clipped = truncate(part.text, widths[i]!);
      const pad = " ".repeat(Math.max(0, widths[i]! - length(clipped)));
      return (part.style && clipped !== "" ? part.style(clipped) : clipped) + pad;
    });
    const joined = drawn.join(GAP).replace(/\s+$/, "");
    return options.maxWidth !== undefined && length(stripAnsi(joined)) > options.maxWidth ? clip(joined, options.maxWidth) : joined;
  };

  return [
    line(columns.map((column) => ({ text: column.header, style: options.headerStyle }))),
    ...cells.map((row) => line(row)),
  ];
}

const ESC = String.fromCharCode(27);
const SEQUENCE = new RegExp("(" + ESC + "\\[[0-9;]*m)");

/** Cuts a possibly styled line to `width` visible characters, resetting any style it cut inside. */
function clip(styled: string, width: number): string {
  if (!styled.includes(ESC)) return truncate(styled, width);
  let visible = 0;
  let out = "";
  for (const token of styled.split(SEQUENCE)) {
    if (token.startsWith(ESC)) {
      out += token;
      continue;
    }
    const piece = [...token].slice(0, Math.max(0, width - visible)).join("");
    out += piece;
    visible += length(piece);
  }
  return out + ESC + "[0m";
}
