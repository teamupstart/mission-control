/**
 * Line helpers for Pi's TUI, which draws `string[]` and counts columns itself. Every glyph the
 * headless surfaces draw is one cell wide, as modv2's banner assumes, so a cell is a code point once
 * SGR escapes are removed.
 */

const ESC = String.fromCharCode(27);
const SGR = new RegExp(`${ESC}\\[[0-9;]*m`, "g");
const SGR_PART = new RegExp(`(${ESC}\\[[0-9;]*m)`);
const RESET = `${ESC}[0m`;

export function stripAnsi(text: string): string {
  return text.replace(SGR, "");
}

export function cells(text: string): number {
  return [...stripAnsi(text)].length;
}

/**
 * Cuts `text` to `width` cells, keeping its escapes, and ends a cut line in `…`. A line that fits is
 * returned unchanged.
 */
export function truncate(text: string, width: number): string {
  if (width <= 0) return "";
  if (cells(text) <= width) return text;
  let out = "";
  let used = 0;
  const keep = width - 1;
  for (const part of text.split(SGR_PART)) {
    if (part.startsWith(`${ESC}[`)) { out += part; continue; }
    for (const ch of part) {
      if (used >= keep) return `${out}…${RESET}`;
      out += ch;
      used += 1;
    }
  }
  return `${out}…${RESET}`;
}

/**
 * `parts` joined by `gap` on as few lines of `width` cells as they take, each line after the first
 * starting with `indent`. A part moves whole to the next line rather than being cut, as modv2's rows
 * wrap; only a part wider than a line by itself is cut, by the caller's `truncate`.
 */
export function flow(parts: readonly string[], gap: string, width: number, indent = ""): string[] {
  const out: string[] = [];
  let line = "";
  for (const part of parts) {
    const next = line === "" ? `${indent}${part}` : `${line}${gap}${part}`;
    if (line !== "" && cells(next) > width) {
      out.push(line);
      line = `${indent}${part}`;
    } else line = next;
  }
  if (line !== "") out.push(line);
  return out;
}

/** Pads `text` with spaces to exactly `width` cells, cutting it first when it is longer. */
export function fit(text: string, width: number): string {
  const cut = truncate(text, width);
  return cut + " ".repeat(Math.max(0, width - cells(cut)));
}

/** `left` and `right` on one line of `width` cells, `right` against the right edge. */
export function spread(left: string, right: string, width: number): string {
  const gap = width - cells(left) - cells(right);
  if (gap < 1) return fit(`${left} ${right}`, width);
  return `${left}${" ".repeat(gap)}${right}`;
}

function rgb(color: string): string | null {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  return match ? match.slice(1).map((h) => parseInt(h, 16)).join(";") : null;
}

/** A dashboard hex accent (`#rrggbb`) as a 24-bit foreground, for the brand marks Pi's theme has no token for. */
export function hex(color: string, text: string): string {
  const value = rgb(color);
  return value ? `${ESC}[38;2;${value}m${text}${ESC}[39m` : text;
}

/** The same as a background. */
export function hexBg(color: string, text: string): string {
  const value = rgb(color);
  return value ? `${ESC}[48;2;${value}m${text}${ESC}[49m` : text;
}
