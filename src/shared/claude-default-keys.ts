/**
 * What Claude Code does with a key by default, for the warnings Settings > Keyboard shows before a
 * headless shortcut takes that key over. The one list of them.
 *
 * RECHECK AT EACH CLAUDE CODE UPGRADE against https://code.claude.com/docs/en/keybindings and
 * https://code.claude.com/docs/en/interactive-mode. Last checked against the docs on 2026-12-29.
 * The docs say the text editing keys cannot be remapped, but on Claude Code 2.1.358 a `command:`
 * binding takes precedence over them, so they are listed here.
 *
 * Browser safe: no `node:` imports.
 */

export interface ClaudeDefaultKey {
  /** What the key does, as the warning quotes it. */
  does: string;
  /** Losing it is costly enough that saving asks first. */
  confirm?: true;
}

const confirm = (does: string): ClaudeDefaultKey => ({ does, confirm: true });
const note = (does: string): ClaudeDefaultKey => ({ does });

/** Keyed by the chord as `normalizeChord` spells it. */
export const CLAUDE_DEFAULT_KEYS: Readonly<Record<string, ClaudeDefaultKey>> = {
  "ctrl+r": confirm("history search"),
  "ctrl+o": confirm("transcript"),
  "ctrl+b": confirm("background a task"),
  "ctrl+j": confirm("new line"),
  "ctrl+v": confirm("paste image"),
  "ctrl+a": confirm("line start"),
  "ctrl+e": confirm("line end"),
  "ctrl+k": confirm("delete to line end"),
  "ctrl+u": confirm("delete to line start"),
  "ctrl+w": confirm("delete word"),
  "ctrl+y": confirm("paste deleted text"),
  "ctrl+s": note("stash prompt"),
  "ctrl+l": note("redraw screen"),
  "ctrl+g": note("external editor"),
  "ctrl+f": note("cursor right"),
  "ctrl+t": note("task list"),
  "ctrl+p": note("previous history"),
  "ctrl+n": note("next history"),
  "ctrl+z": note("suspend"),
  "ctrl+_": note("undo"),
  "ctrl+shift+-": note("undo"),
  "ctrl+]": note("reopen artifact"),
  "ctrl+enter": note("send now"),
  "alt+p": note("model picker"),
  "alt+t": note("extended thinking"),
  "alt+o": note("fast mode"),
  "alt+w": note("workflow keyword"),
  "alt+m": note("cycle permission mode (Windows)"),
  "alt+v": note("paste image (Windows)"),
  "alt+b": note("back one word"),
  "alt+f": note("forward one word"),
  "alt+d": note("delete next word"),
  "alt+y": note("cycle pasted text"),
};

/**
 * The keys a terminal or Claude Code never gives up, with why. A terminal in its usual mode sends the
 * second four as another key altogether.
 */
export const REFUSED_KEYS: Readonly<Record<string, string>> = {
  "ctrl+c": "Claude Code keeps ctrl+c for interrupting",
  "ctrl+d": "Claude Code keeps ctrl+d for exiting",
  "ctrl+h": "a terminal sends ctrl+h as Backspace",
  "ctrl+i": "a terminal sends ctrl+i as Tab",
  "ctrl+m": "a terminal sends ctrl+m as Enter",
  "ctrl+[": "a terminal sends ctrl+[ as Esc",
};
