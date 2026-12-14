import type { PickItem, Picker } from "../commands/types.ts";
import { truncate } from "./table.ts";

/**
 * The terminal picker a command opens when it needs a target and was given none. Type to filter,
 * arrows to move, Enter to choose, Esc or Ctrl-C to cancel. The state machine is pure
 * (`pickerStep`) so a test drives it key by key; `terminalPicker` is the thin shell that reads raw
 * keys and draws on stderr, because stdout carries data only.
 */

export interface PickerState {
  items: readonly PickItem[];
  filter: string;
  /** Index into the filtered list. */
  cursor: number;
}

export type PickerKey =
  | { kind: "char"; text: string }
  | { kind: "backspace" }
  | { kind: "up" }
  | { kind: "down" }
  | { kind: "enter" }
  | { kind: "cancel" };

export type PickerOutcome =
  | { done: false; state: PickerState }
  | { done: true; index: number }
  | { done: true; cancelled: true };

/** The items whose label or detail contains the filter, in any letter case, with their own indexes. */
export function visibleItems(state: Pick<PickerState, "items" | "filter">): Array<{ item: PickItem; index: number }> {
  const wanted = state.filter.toLowerCase();
  return state.items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => wanted === "" || `${item.label} ${item.detail ?? ""}`.toLowerCase().includes(wanted));
}

export function initialPickerState(items: readonly PickItem[]): PickerState {
  return { items, filter: "", cursor: 0 };
}

/** Applies one key. Enter on an empty filtered list does nothing, so it never chooses nothing. */
export function pickerStep(state: PickerState, key: PickerKey): PickerOutcome {
  const visible = visibleItems(state);
  switch (key.kind) {
    case "cancel":
      return { done: true, cancelled: true };
    case "enter": {
      const chosen = visible[state.cursor];
      return chosen ? { done: true, index: chosen.index } : { done: false, state };
    }
    case "up":
      return { done: false, state: { ...state, cursor: Math.max(0, state.cursor - 1) } };
    case "down":
      return { done: false, state: { ...state, cursor: Math.min(Math.max(0, visible.length - 1), state.cursor + 1) } };
    case "backspace":
      return { done: false, state: { ...state, filter: state.filter.slice(0, -1), cursor: 0 } };
    case "char":
      return { done: false, state: { ...state, filter: state.filter + key.text, cursor: 0 } };
  }
}

const ESC = String.fromCharCode(27);

/**
 * Turns raw terminal input into keys. It keeps what it has not finished reading, so an arrow split
 * across two chunks is still an arrow and not an Esc. A lone Esc is held until `flush`, because the
 * start of an arrow looks the same. Escape sequences it does not know (Delete, Home, function keys,
 * Alt-keys) are consumed whole and ignored, so no stray character reaches the filter.
 */
export class KeyDecoder {
  private pending = "";

  /** True while the last bytes read may be the start of a longer sequence. */
  get waiting(): boolean {
    return this.pending !== "";
  }

  feed(chunk: string): PickerKey[] {
    const input = this.pending + chunk;
    this.pending = "";
    const keys: PickerKey[] = [];
    for (let i = 0; i < input.length; i++) {
      const c = input[i]!;
      if (c === "\u0003" || c === "\u0004") keys.push({ kind: "cancel" });
      else if (c === "\r" || c === "\n") keys.push({ kind: "enter" });
      else if (c === "\u007f" || c === "\b") keys.push({ kind: "backspace" });
      else if (c === ESC) {
        const next = input[i + 1];
        if (next === undefined) {
          this.pending = ESC;
          break;
        }
        if (next === "\u0003" || next === "\u0004" || next === ESC) {
          // Esc then Ctrl-C, Ctrl-D or Esc is still a cancel, not an Alt key.
          keys.push({ kind: "cancel" });
          i += 1;
          continue;
        }
        if (next !== "[" && next !== "O") {
          i += 1; // Alt plus a key: not one this picker uses.
          continue;
        }
        // A control sequence: parameter bytes, then one final byte from @ to ~.
        let end = i + 2;
        while (end < input.length && input.charCodeAt(end) >= 0x20 && input.charCodeAt(end) <= 0x3f) end++;
        if (end >= input.length) {
          this.pending = input.slice(i);
          break;
        }
        const final = input[end]!;
        if (end === i + 2 && final === "A") keys.push({ kind: "up" });
        else if (end === i + 2 && final === "B") keys.push({ kind: "down" });
        i = end;
      } else if (c >= " ") keys.push({ kind: "char", text: c });
    }
    return keys;
  }

  /** What a held lone Esc means once nothing followed it: cancel. Anything longer is dropped. */
  flush(): PickerKey[] {
    const held = this.pending;
    this.pending = "";
    return held === ESC ? [{ kind: "cancel" }] : [];
  }
}

const MAX_ROWS = 10;

/**
 * The picker's lines: the prompt with the filter, then a window of items around the cursor. With
 * `columns`, every line is cut to fit, so one line is one screen row and a redraw clears exactly
 * what was drawn.
 */
export function renderPicker(prompt: string, state: PickerState, columns?: number): string[] {
  const visible = visibleItems(state);
  const start = Math.min(Math.max(0, state.cursor - MAX_ROWS + 1), Math.max(0, visible.length - MAX_ROWS));
  const lines = [`${prompt} ${state.filter}`];
  if (visible.length === 0) lines.push("  (nothing matches)");
  for (const [row, { item }] of visible.slice(start, start + MAX_ROWS).entries()) {
    const mark = start + row === state.cursor ? ">" : " ";
    // A long name must not push the session id past the edge, but only a row whose detail leads with
    // an id needs the room reserved: any other row keeps its whole name, which is what tells it apart.
    // The label keeps a third of the width at most on a row that shows an id.
    const labelRoom = columns === undefined || !item.detail?.startsWith("id ") ? undefined : Math.max(8, Math.floor((columns - 5) / 3));
    const label = labelRoom === undefined ? item.label : truncate(item.label, labelRoom);
    lines.push(`${mark} ${label}${item.detail ? `  ${item.detail}` : ""}`);
  }
  lines.push("  type to filter, arrows to move, Enter to choose, Esc to cancel");
  // One column short of the width: a line that fills the last column can wrap on some terminals.
  return columns === undefined ? lines : lines.map((line) => truncate(line, Math.max(1, columns - 1)));
}

/**
 * Whether a picker may open: stdin, stdout and stderr are all terminals. It reads keys from stdin
 * and draws on stderr, so a redirected stderr would hide the menu from a command still waiting on a key.
 */
export function canPick(tty: { stdin: boolean; stdout: boolean; stderr: boolean }): boolean {
  return tty.stdin && tty.stdout && tty.stderr;
}

/** What the terminal picker reads and draws on. A test passes fakes. */
export interface PickerStreams {
  stdin: {
    setRawMode: (raw: boolean) => unknown;
    resume: () => unknown;
    pause: () => unknown;
    setEncoding: (encoding: "utf8") => unknown;
    on: (event: "data", listener: (chunk: string) => void) => unknown;
    off: (event: "data", listener: (chunk: string) => void) => unknown;
  };
  stderr: (text: string) => void;
  /** The terminal's width; absent means lines are not cut. */
  columns?: number;
}

/** How long a lone Esc waits for the rest of an arrow before it means cancel. */
export const ESC_WAIT_MS = 50;

export function terminalPicker(streams: PickerStreams): Picker {
  return (prompt, items) =>
    new Promise<number | null>((resolve) => {
      let state = initialPickerState(items);
      const decoder = new KeyDecoder();
      let drawn = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const draw = () => {
        const lines = renderPicker(prompt, state, streams.columns);
        if (drawn > 0) streams.stderr(`${ESC}[${drawn}A${ESC}[J`);
        streams.stderr(`${lines.join("\n")}\n`);
        drawn = lines.length;
      };
      const finish = (answer: number | null) => {
        if (timer) clearTimeout(timer);
        streams.stdin.off("data", onData);
        streams.stdin.setRawMode(false);
        streams.stdin.pause();
        if (drawn > 0) streams.stderr(`${ESC}[${drawn}A${ESC}[J`);
        resolve(answer);
      };
      /** Applies keys; true when the picker finished. */
      const apply = (keys: PickerKey[]): boolean => {
        for (const key of keys) {
          const outcome = pickerStep(state, key);
          if (outcome.done) {
            finish("index" in outcome ? outcome.index : null);
            return true;
          }
          state = outcome.state;
        }
        return false;
      };
      const onData = (chunk: string) => {
        if (timer) clearTimeout(timer);
        if (apply(decoder.feed(chunk))) return;
        draw();
        if (decoder.waiting) {
          timer = setTimeout(() => {
            if (!apply(decoder.flush())) draw();
          }, ESC_WAIT_MS);
        }
      };
      streams.stdin.setRawMode(true);
      streams.stdin.setEncoding("utf8");
      streams.stdin.resume();
      streams.stdin.on("data", onData);
      draw();
    });
}
