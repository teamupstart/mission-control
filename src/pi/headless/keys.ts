/**
 * Raw terminal input as the keys the headless surfaces act on. Pi hands `onTerminalInput` the bytes
 * the terminal sent, in either the legacy encoding or the kitty keyboard protocol's `CSI … u` form,
 * so both are read here. Anything else is not a key these surfaces take, and goes on to Pi.
 */
export type Key =
  | { name: "return" | "escape" | "tab" | "up" | "down" | "left" | "right" | "backspace"; shift?: true }
  | { name: "char"; char: string };

const ESC = String.fromCharCode(27);
const LEGACY: Record<string, Key> = {
  "\r": { name: "return" },
  "\n": { name: "return" },
  [ESC]: { name: "escape" },
  "\t": { name: "tab" },
  [`${ESC}[Z`]: { name: "tab", shift: true },
  "\u007f": { name: "backspace" },
  "\b": { name: "backspace" },
  [`${ESC}[A`]: { name: "up" },
  [`${ESC}[B`]: { name: "down" },
  [`${ESC}[C`]: { name: "right" },
  [`${ESC}[D`]: { name: "left" },
  [`${ESC}OA`]: { name: "up" },
  [`${ESC}OB`]: { name: "down" },
  [`${ESC}OC`]: { name: "right" },
  [`${ESC}OD`]: { name: "left" },
};
const KITTY = new RegExp(`^${ESC}\\[(\\d+)(?::\\d+)*(?:;(\\d+)(?::\\d+)?)?u$`);
const KITTY_ARROW = new RegExp(`^${ESC}\\[1;(\\d+)([ABCD])$`);
const ARROWS: Record<string, Key["name"]> = { A: "up", B: "down", C: "right", D: "left" };

/** The key `data` is, or null when it is a chord or a sequence these surfaces leave to Pi. */
export function parseKey(data: string): Key | null {
  const legacy = LEGACY[data];
  if (legacy) return legacy;
  const kitty = KITTY.exec(data);
  if (kitty) {
    const code = Number(kitty[1]);
    const modifiers = kitty[2] ? Number(kitty[2]) - 1 : 0;
    const shift = modifiers === 1;
    // Anything held besides shift (ctrl, alt, super) is a chord: not a key here.
    if (modifiers !== 0 && !shift) return null;
    if (code === 13) return { name: "return", ...(shift ? { shift: true as const } : {}) };
    if (code === 27) return { name: "escape" };
    if (code === 9) return { name: "tab", ...(shift ? { shift: true as const } : {}) };
    if (code === 127) return { name: "backspace" };
    if (code >= 32 && code !== 127) return { name: "char", char: String.fromCodePoint(code) };
    return null;
  }
  const arrow = KITTY_ARROW.exec(data);
  if (arrow && arrow[1] === "1") return { name: ARROWS[arrow[2]!] as "up" };
  if ([...data].length === 1 && data >= " ") return { name: "char", char: data };
  return null;
}
