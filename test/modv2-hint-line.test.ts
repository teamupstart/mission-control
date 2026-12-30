import assert from "node:assert/strict";
import test from "node:test";
import { SCREEN_SHORTCUTS } from "../src/shared/headless-shortcuts.ts";
import { escTarget, isPlainEscape, type EscState } from "../src/modv2/hooks/esc.ts";
import { hintLine, spelledChord } from "../src/modv2/hooks/hint-line.ts";

const chords = new Map(SCREEN_SHORTCUTS.map((shortcut) => [shortcut.command, shortcut.chord]));
const FULL = "Ctrl+S Sessions · Ctrl+Q Inbox (1) · Ctrl+L Launch · Ctrl+F Flows · Ctrl+G Retro";

test("the line lists every screen's key and name, with what is waiting", () => {
  assert.equal(hintLine({ chords, counts: { inbox: 1 }, columns: 100 }), FULL);
  assert.equal(hintLine({ chords, counts: { inbox: 0, retro: 2 }, columns: 100 }), "Ctrl+S Sessions · Ctrl+Q Inbox · Ctrl+L Launch · Ctrl+F Flows · Ctrl+G Retro (2)");
});

test("a narrow terminal loses whole screens, the ones with nothing waiting first, and never wraps", () => {
  for (const columns of [78, 60, 45, 30, 20]) {
    const line = hintLine({ chords, counts: { inbox: 1 }, columns });
    assert.ok(line.length <= columns, `${columns}: ${line}`);
    assert.match(line, /Ctrl\+Q Inbox \(1\)/, `${columns}: the waiting screen stays`);
  }
  assert.equal(hintLine({ chords, counts: { inbox: 1 }, columns: 74 }), FULL.replaceAll(" · ", " "), "an 80-column terminal keeps all five");
  assert.equal(hintLine({ chords, counts: { inbox: 1 }, columns: 70 }), "Ctrl+S Sessions · Ctrl+Q Inbox (1) · Ctrl+L Launch · Ctrl+F Flows");
});

test("no width makes the line overflow or cut a name", () => {
  const long = new Map(chords).set("mission-key-waiting", "ctrl+x ctrl+q");
  const unbound = new Map(chords);
  unbound.delete("mission-key-workflows");
  for (const bound of [chords, long, unbound, new Map<string, string>()]) {
    for (let columns = 0; columns <= 90; columns += 1) {
      const line = hintLine({ chords: bound, counts: { inbox: 1 }, columns });
      assert.ok(line.length <= columns, `${columns}: ${line}`);
    }
  }
  assert.equal(hintLine({ chords: long, counts: { inbox: 1 }, columns: 20 }), "Inbox (1)", "the count outlives a long chord");
});

test("it shows the keys as bound, and a screen with none points to mctl setup", () => {
  const moved = new Map(chords);
  moved.set("mission-key-sessions", "ctrl+x s");
  moved.delete("mission-key-workflows");
  assert.equal(
    hintLine({ chords: moved, counts: {}, columns: 100 }),
    "Ctrl+X S Sessions · Ctrl+Q Inbox · Ctrl+L Launch · Ctrl+G Retro · mctl setup binds Flows",
  );
  assert.equal(hintLine({ chords: moved, counts: {}, columns: 70 }), "Ctrl+X S Sessions Ctrl+Q Inbox Ctrl+L Launch Ctrl+G Retro · mctl setup");
  assert.equal(hintLine({ chords: new Map(), counts: {}, columns: 80 }), "Run mctl setup to bind Mission Control keys");
  assert.equal(hintLine({ chords: new Map(), counts: {}, columns: 20 }), "mctl setup");
});

test("modifiers are spelled out", () => {
  assert.equal(spelledChord("control+shift+f"), "Ctrl+Shift+F");
  assert.equal(spelledChord("meta+s"), "Alt+S");
});

const CLOSED: EscState = { filing: false, reader: false, retro: false, workflows: false, pane: false };

test("Esc acts on the nearest thing open, and on nothing lets the key through", () => {
  assert.equal(escTarget(CLOSED), null);
  assert.equal(escTarget({ ...CLOSED, pane: true }), "pane");
  assert.equal(escTarget({ ...CLOSED, pane: true, workflows: true }), "workflows");
  assert.equal(escTarget({ ...CLOSED, retro: true, reader: true }), "reader");
  assert.equal(escTarget({ ...CLOSED, filing: true, pane: true }), "filing");
});

test("only Esc alone is the rule's key", () => {
  assert.equal(isPlainEscape({ key: "escape" }), true);
  assert.equal(isPlainEscape({ key: "escape", ctrl: true }), false);
  assert.equal(isPlainEscape({ key: "c", ctrl: true }), false, "ctrl+c is Claude Code's");
});
