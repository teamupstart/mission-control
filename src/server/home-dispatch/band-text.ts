// Text a command, a model or a person wrote, made fit for a line of a terminal.

export const TAIL_LINES = 3;

export function duration(ms: number | null): string {
  if (ms === null || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

// eslint-disable-next-line no-control-regex
const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g;
// eslint-disable-next-line no-control-regex
const CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ESCAPE = /\u001b[@-Z\\-_]?/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * One line of text a command, a model or a person wrote, with escape sequences and control characters
 * removed. The band draws these in a terminal that refuses a tree whose text holds an escape, so a
 * command's colour codes must never reach it. The mod strips them again; this keeps them off the wire.
 */
export function bandText(text: string): string {
  return text.replace(OSC, "").replace(CSI, "").replace(ESCAPE, "").replace(/[\t\r\n]+/g, " ").replace(CONTROL, "").trim();
}

export const bandNote = (text: string | null | undefined): string | null => (text ? bandText(text) || null : null);

export function lastLines(text: string, count: number): string[] {
  return text.split("\n").map((line) => bandText(line)).filter((line) => line !== "").slice(-count);
}
