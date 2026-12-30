import assert from "node:assert/strict";
import test from "node:test";
import {
  ALL_SHORTCUTS,
  HEADLESS_SHORTCUTS,
  PANE_SHORTCUT_COMMAND,
  SHORTCUT_CONTEXT,
  SHORTCUT_SLOTS,
  boundChords,
  commandAction,
  keybindingBlocks,
  keybindingsDir,
  keycap,
  shortcutActions,
  shortcutForCommand,
  slotCommand,
} from "../src/shared/headless-shortcuts.ts";
import { COMPONENTS } from "../src/modv2/hooks/visibility.ts";

test("the pane chord has a command of its own, apart from the typed inbox command", () => {
  // The typed `/mission-control-inbox` queues behind a turn and answers in the transcript; the chord
  // must do neither, so it cannot share that command.
  assert.notEqual(PANE_SHORTCUT_COMMAND, COMPONENTS.inbox.command);
  assert.deepEqual(shortcutForCommand(PANE_SHORTCUT_COMMAND), {
    chord: "ctrl+x i", command: "mission-key-inbox", description: "Open, close, or back to list", target: { kind: "pane" },
  });
});

test("every chord is bound in the one context Claude Code runs a command binding from", () => {
  assert.equal(SHORTCUT_CONTEXT, "Chat");
  assert.deepEqual(shortcutActions(), new Set(ALL_SHORTCUTS.map((s) => `command:${s.command}`)));
});

test("every shortcut has its own chord and command, and every slot from 1 to 9 is reachable", () => {
  assert.equal(HEADLESS_SHORTCUTS.length, 8 + 2 * SHORTCUT_SLOTS);
  assert.equal(new Set(HEADLESS_SHORTCUTS.map((s) => s.chord)).size, HEADLESS_SHORTCUTS.length);
  assert.equal(new Set(HEADLESS_SHORTCUTS.map((s) => s.command)).size, HEADLESS_SHORTCUTS.length);
  for (const shortcut of HEADLESS_SHORTCUTS) {
    assert.match(shortcut.chord, /^ctrl\+x /, `${shortcut.command} is under the ctrl+x leader`);
    // `?` would need Shift, which a chord's second stroke does not take reliably in every terminal.
    assert.doesNotMatch(shortcut.chord, /[A-Z?]/, `${shortcut.chord} needs no Shift`);
  }
  for (let slot = 1; slot <= SHORTCUT_SLOTS; slot++) {
    assert.deepEqual(shortcutForCommand(slotCommand("session", slot)), {
      chord: `ctrl+x ${slot}`, command: `mission-session-${slot}`, description: `Open running session ${slot}`, target: { kind: "session", slot },
    });
    assert.equal(shortcutForCommand(slotCommand("resident", slot))?.chord, `ctrl+x r ${slot}`);
  }
  assert.deepEqual(shortcutForCommand("mission-next")?.target, { kind: "step", delta: 1 });
  assert.deepEqual(shortcutForCommand("mission-previous")?.target, { kind: "step", delta: -1 });
  assert.equal(shortcutForCommand("mission-nothing"), undefined);
  assert.equal(commandAction("mission-keys"), "command:mission-keys");
});

test("a keybindings file is read defensively: anything that is not a context with bindings is passed over", () => {
  assert.deepEqual(keybindingBlocks(null), []);
  assert.deepEqual(keybindingBlocks({ bindings: "nope" }), []);
  assert.deepEqual(
    keybindingBlocks({ bindings: [null, 3, { context: 1, bindings: {} }, { context: "Chat", bindings: [] }, { context: "Global", bindings: { "ctrl+k": null } }] }),
    [{ context: "Global", bindings: { "ctrl+k": null } }],
  );
});

test("the chord shown for a command is the one the person bound, from Chat first", () => {
  const file = {
    bindings: [
      { context: "Global", bindings: { "ctrl+x 1": "command:mission-session-1", "ctrl+x p": "command:mission-keys" } },
      {
        context: "Chat",
        bindings: {
          "ctrl+o 1": "command:mission-session-1",
          "ctrl+x i": "command:mission-key-inbox",
          "ctrl+x d": null,
          "ctrl+x z": "command:someone-elses",
        },
      },
    ],
  };
  const chords = boundChords(file);
  assert.equal(chords.get("mission-session-1"), "ctrl+o 1", "the Chat rebinding wins over a Global one");
  assert.equal(chords.get("mission-key-inbox"), "ctrl+x i");
  assert.equal(chords.get("mission-keys"), "ctrl+x p", "a chord bound only in another context still names the command");
  assert.equal(chords.has("mission-key-dispatch"), false, "an unbound chord binds nothing");
  assert.equal(chords.has("someone-elses"), false, "only the mod's own commands are read");
  assert.deepEqual(boundChords(undefined), new Map());
});

test("a keycap draws modifiers as glyphs and keeps the strokes apart", () => {
  assert.equal(keycap("ctrl+x 2"), "⌃x 2");
  assert.equal(keycap("ctrl+x r 2"), "⌃x r 2");
  assert.equal(keycap("  alt+shift+k "), "⌥⇧k");
  assert.equal(keycap("cmd+1"), "⌘1");
  assert.equal(keycap("hyper+j"), "hyper+j", "a modifier it does not know is spelled out");
});

test("keybindingsDir is the one rule for where Claude Code keeps its keybindings", () => {
  assert.equal(keybindingsDir("/cfg", "/home/me"), "/cfg");
  assert.equal(keybindingsDir("  /cfg  ", "/home/me"), "/cfg");
  assert.equal(keybindingsDir("   ", "/home/me"), "/home/me/.claude");
  assert.equal(keybindingsDir(undefined, "/home/me"), "/home/me/.claude");
  assert.equal(keybindingsDir(undefined, undefined), null);
});
