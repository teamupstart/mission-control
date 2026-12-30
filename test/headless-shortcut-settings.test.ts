import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { tempDir } from "./temp-root.mjs";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { HEADLESS_MODE_FLAG_ID, ONE_PRESS_SHORTCUTS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import {
  HEADLESS_KEYBINDINGS_ROUTE,
  HEADLESS_ROWS,
  chordWarning,
  headlessRowValues,
  keybindingsShapeError,
  setHeadlessRow,
  terminalChordFromEvent,
} from "../src/shared/headless-shortcut-settings.ts";
import { mergeShortcuts } from "../src/cli/keybindings.ts";
import { setAppConfig } from "../src/server/db.ts";
import { reloadFeatureFlags } from "../src/server/feature-flags/index.ts";
import { headlessRowsNow, headlessShortcutSettings, registerHeadlessKeybindingRoutes } from "../src/server/headless-keybindings.ts";

// A disposable Claude config directory: the routes must never reach a real keybindings.json.
const configDir = tempDir("headless-keybindings-");
process.env.CLAUDE_CONFIG_DIR = configDir;
const path = join(configDir, "keybindings.json");

type File = { bindings: { context: string; bindings: Record<string, string | null> }[] };
const setup = () => mergeShortcuts(null, true).next as File & Record<string, unknown>;
const chat = (file: unknown) => (file as File).bindings.find((b) => b.context === "Chat")!.bindings;
const edited = (file: unknown, row: Parameters<typeof setHeadlessRow>[1], chord: string) => {
  const edit = setHeadlessRow(file, row, chord);
  assert.ok(edit.ok, edit.ok ? "" : edit.error);
  return edit.next;
};

test("each warning level matches the table, and no default asks for confirmation", () => {
  for (const chord of ["ctrl+c", "ctrl+d", "ctrl+h", "ctrl+i", "ctrl+m", "ctrl+["]) {
    assert.equal(chordWarning("sessions", chord)?.level, "refused", chord);
  }
  for (const chord of ["r", "o", "b", "j", "v", "a", "e", "k", "u", "w", "y"].map((k) => `ctrl+${k}`)) {
    assert.equal(chordWarning("sessions", chord)?.level, "confirm", chord);
  }
  assert.deepEqual(chordWarning("inbox", "ctrl+s"), { level: "note", message: `Replaces Claude Code's "stash prompt"` });
  for (const chord of ["ctrl+l", "ctrl+g", "ctrl+f", "ctrl+t"]) assert.equal(chordWarning("sessions", chord)?.level, "note", chord);
  for (const row of HEADLESS_ROWS) assert.notEqual(chordWarning(row.id, row.defaultChord)?.level, "confirm", row.id);
  assert.equal(chordWarning("jump", "ctrl+x"), null);
  assert.equal(chordWarning("sessions", "ctrl+x")?.level, "note");
  assert.equal(chordWarning("sessions", "s")?.level, "refused", "a bare letter would stop typing");
  assert.equal(chordWarning("sessions", "f5"), null);
  assert.equal(chordWarning("sessions", "cmd+k")?.level, "refused", "a terminal does not deliver ⌘ alone");
  assert.equal(chordWarning("sessions", "cmd+ctrl+k")?.level, "note");
});

test("a chord with no key, or with a modifier it does not know, is refused", () => {
  for (const chord of ["ctrl+", "alt+", "ctrl+shift", "ctrl+alt", "ctrl+ctrl", "ctrl++", "hyper+ctrl+k"]) {
    assert.equal(chordWarning("sessions", chord)?.level, "refused", chord);
  }
});

test("ctrl+shift and a letter is judged as the key a plain terminal sends for it", () => {
  assert.deepEqual(chordWarning("sessions", "ctrl+shift+s"), {
    level: "confirm",
    message: `Many terminals send ctrl+shift+s as ctrl+s, so it may never fire there (ctrl+s is Claude Code's "stash prompt")`,
  });
  assert.equal(chordWarning("inbox", "ctrl+shift+z")?.message, `Many terminals send ctrl+shift+z as ctrl+z, so it may never fire there (ctrl+z is Claude Code's "suspend")`);
  assert.equal(chordWarning("inbox", "ctrl+shift+q")?.message, "Many terminals send ctrl+shift+q as ctrl+q, so it may never fire there");
  for (const chord of ["ctrl+shift+c", "ctrl+shift+d", "ctrl+shift+m", "shift+ctrl+h", "control+shift+i"]) {
    assert.equal(chordWarning("sessions", chord)?.level, "refused", chord);
  }
  assert.equal(chordWarning("jump", "ctrl+shift+r")?.level, "confirm");
  assert.equal(chordWarning("sessions", "ctrl+alt+shift+c")?.level, "confirm", "alt keeps it apart from ctrl+c");
  assert.equal(chordWarning("sessions", "alt+shift+p"), null, "a terminal keeps Shift with alt alone");
  assert.equal(chordWarning("sessions", "ctrl+shift+f5"), null, "only letters lose Shift");
});

test("a screen row renames only its own entry, in place, and keeps everything else", () => {
  const file = setup();
  chat(file)["ctrl+shift+z"] = "command:compact";
  file.bindings.push({ context: "Pane", bindings: { "ctrl+s": "pane:save" } });
  const before = Object.keys(chat(file));
  const next = edited(file, "sessions", "ctrl+n")!;
  assert.deepEqual(Object.keys(chat(next)), before.map((c) => (c === "ctrl+s" ? "ctrl+n" : c)));
  assert.equal(chat(next)["ctrl+n"], "command:mission-key-sessions");
  assert.equal(chat(next)["ctrl+shift+z"], "command:compact");
  assert.deepEqual((next as unknown as File).bindings.at(-1), { context: "Pane", bindings: { "ctrl+s": "pane:save" } });
  assert.equal(chat(file)["ctrl+s"], "command:mission-key-sessions", "the input is not changed");
  assert.equal(edited(next, "sessions", "ctrl+n"), null, "binding what is bound writes nothing");
  assert.deepEqual(headlessRowValues(next).sessions, { chord: "ctrl+n", others: [] });
});

test("a key bound to anything else is refused, never overwritten", () => {
  for (const [context, action] of [["Chat", "command:compact"], ["Global", "app:toggleTodos"], ["Chat", null]] as const) {
    const file = setup();
    file.bindings.push({ context, bindings: { "ctrl+n": action } });
    const result = setHeadlessRow(file, "sessions", "ctrl+n");
    assert.equal(result.ok, false, `${context} ${action}`);
  }
  const taken = setHeadlessRow(setup(), "sessions", "ctrl+q");
  assert.ok(!taken.ok && /Open or close the Inbox/.test(taken.error));
  const prefix = setHeadlessRow(setup(), "sessions", "ctrl+x");
  assert.ok(!prefix.ok && /starts with it/.test(prefix.error));
});

test("Jump to moves every jump chord and leaves the chip chords, and reset brings them back", () => {
  const file = setup();
  const next = edited(file, "jump", "ctrl+n")!;
  const bound = Object.entries(chat(next)).filter(([, a]) => /mission-(session|resident|next|previous|keys)/.test(a!));
  assert.equal(bound.length, 21);
  assert.ok(bound.every(([chord]) => chord.startsWith("ctrl+n ")), bound.join(" "));
  assert.equal(chat(next)["ctrl+n r 9"], "command:mission-resident-9");
  assert.equal(chat(next)["ctrl+x a"], "command:mission-key-agent");
  assert.deepEqual(headlessRowValues(next).jump, { chord: "ctrl+n", others: [] });
  for (const row of HEADLESS_ROWS) {
    if (row.id !== "jump") assert.equal(headlessRowValues(next)[row.id].chord, row.defaultChord);
  }
  assert.deepEqual(chat(edited(next, "jump", "ctrl+x")), chat(file));
});

test("Jump to is refused whole when any new chord is taken, and does not restore a jump that was unbound", () => {
  const file = setup();
  chat(file)["ctrl+n 3"] = "command:compact";
  const result = setHeadlessRow(file, "jump", "ctrl+n");
  assert.ok(!result.ok && /ctrl\+n 3/.test(result.error));
  const stale = setup();
  chat(stale)["ctrl+x 1"] = null;
  const next = edited(stale, "jump", "ctrl+n")!;
  assert.ok(!Object.values(chat(next)).includes("command:mission-session-1"));
  assert.equal(chat(next)["ctrl+x 1"], null);
});

test("an empty file gets the row, and a shape that would be lost is refused", () => {
  const made = edited(null, "retro", "ctrl+g")!;
  assert.deepEqual(chat(made), { "ctrl+g": "command:mission-key-retro" });
  assert.equal(headlessRowValues(null).jump.chord, null);
  for (const shape of [[], "text", { bindings: {} }]) {
    assert.ok(keybindingsShapeError(shape));
    assert.equal(setHeadlessRow(shape, "retro", "ctrl+g").ok, false);
  }
});

test("a keydown is spelled as Claude Code spells it", () => {
  const press = (key: string, code: string, mods: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>> = {}) =>
    terminalChordFromEvent({ key, code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods });
  assert.equal(press("s", "KeyS", { ctrlKey: true }), "ctrl+s");
  assert.equal(press("π", "KeyP", { altKey: true }), "alt+p");
  assert.equal(press("z", "KeyY", { altKey: true }), "alt+z", "the layout's letter, not the physical key");
  assert.equal(press("Dead", "KeyE", { altKey: true }), "alt+e");
  assert.equal(press("S", "KeyS", { ctrlKey: true, shiftKey: true }), "ctrl+shift+s");
  assert.equal(press("ArrowUp", "ArrowUp", { ctrlKey: true }), "ctrl+up");
  assert.equal(press("[", "BracketLeft", { ctrlKey: true }), "ctrl+[");
  assert.equal(press("Control", "ControlLeft", { ctrlKey: true }), null);
});

test("the routes read the file each time, write it, and leave a broken one byte for byte", async () => {
  const flags = (overrides: Record<string, boolean>) => {
    setAppConfig(APP_CONFIG_ENTRIES.featureFlags, { enableAll: false, overrides });
    reloadFeatureFlags();
  };
  flags({ [HEADLESS_MODE_FLAG_ID]: true, [ONE_PRESS_SHORTCUTS_FLAG_ID]: true });
  const app = new Hono();
  registerHeadlessKeybindingRoutes(app);
  const get = async () => (await (await app.request(HEADLESS_KEYBINDINGS_ROUTE)).json()) as { status: string; rows?: Record<string, { chord: string | null }> };
  const put = (body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
    app.request(HEADLESS_KEYBINDINGS_ROUTE, { method: "PUT", headers, body: JSON.stringify(body) });

  writeFileSync(path, JSON.stringify(setup()));
  assert.equal((await get()).rows?.sessions?.chord, "ctrl+s");
  assert.equal((await put({ row: "sessions", chord: "ctrl+n" })).status, 200);
  assert.equal(chat(JSON.parse(readFileSync(path, "utf8")))["ctrl+n"], "command:mission-key-sessions");
  assert.deepEqual(readdirSync(configDir), ["keybindings.json"], "no temporary file is left");
  assert.equal(headlessShortcutSettings.find((s) => s.key === "headlessShortcuts.sessions")?.access, "read-only");

  // A hand edit shows on the next read.
  const file = JSON.parse(readFileSync(path, "utf8")) as File;
  delete chat(file)["ctrl+n"];
  chat(file)["ctrl+t"] = "command:mission-key-sessions";
  writeFileSync(path, JSON.stringify(file));
  assert.equal((await get()).rows?.sessions?.chord, "ctrl+t");

  assert.equal((await put({ row: "sessions", chord: "ctrl+c" })).status, 400);
  assert.equal((await put({ row: "sessions", chord: "cmd+k" })).status, 400);
  assert.equal((await put({ row: "sessions", chord: "ctrl+r" })).status, 409);
  assert.equal((await put({ row: "sessions", chord: "ctrl+r", confirmed: true })).status, 200);
  assert.equal((await put({ row: "sessions", chord: "ctrl+n m" })).status, 400, "one keystroke only");
  assert.equal((await put({ row: "sessions", chord: "ctrl+n" }, { "content-type": "application/json", origin: "https://example.com" })).status, 403);

  const broken = `{ "bindings": [ // mine\n`;
  writeFileSync(path, broken);
  assert.equal((await get()).status, "invalid");
  assert.equal((await put({ row: "sessions", chord: "ctrl+n" })).status, 409);
  assert.equal(readFileSync(path, "utf8"), broken);

  flags({ [HEADLESS_MODE_FLAG_ID]: true, [ONE_PRESS_SHORTCUTS_FLAG_ID]: false });
  writeFileSync(path, JSON.stringify(setup()));
  assert.equal((await put({ row: "sessions", chord: "ctrl+n" })).status, 409, "combos off");
  assert.equal((await put({ row: "jump", chord: "ctrl+n" })).status, 200);
  flags({});
  assert.equal((await app.request(HEADLESS_KEYBINDINGS_ROUTE)).status, 404);
});

test("jumps that disagree and a screen's second chord are reported as others", () => {
  const values = headlessRowValues({ bindings: [{ context: "Chat", bindings: {
    "ctrl+x 1": "command:mission-session-1",
    "ctrl+n 2": "command:mission-session-2",
    "ctrl+s": "command:mission-key-sessions",
    "ctrl+t": "command:mission-key-sessions",
  } }] });
  assert.deepEqual(values.jump, { chord: null, others: ["ctrl+x", "ctrl+n"] });
  assert.deepEqual(values.sessions, { chord: "ctrl+s", others: ["ctrl+t"] });
});

test("a session reads the file's values, unbound rows with no file, and null from a broken one", () => {
  const read = () => Object.fromEntries(headlessShortcutSettings.map((setting) => {
    assert.equal(setting.access, "read-only");
    return [setting.key.replace("headlessShortcuts.", ""), setting.access === "read-only" ? setting.read() : undefined];
  }));
  const all = (value: null) => Object.fromEntries(HEADLESS_ROWS.map((row) => [row.id, value]));

  writeFileSync(path, JSON.stringify(setup()));
  assert.deepEqual(read(), Object.fromEntries(HEADLESS_ROWS.map((row) => [row.id, row.defaultChord])));
  writeFileSync(path, JSON.stringify(edited(setup(), "sessions", "ctrl+n")));
  assert.equal(read().sessions, "ctrl+n");

  rmSync(path);
  assert.deepEqual(read(), all(null));
  assert.equal(headlessRowsNow()?.sessions.chord, null, "a missing file is readable, with nothing bound");
  for (const broken of ["{ not json", "[]"]) {
    writeFileSync(path, broken);
    assert.equal(headlessRowsNow(), null, broken);
    assert.deepEqual(read(), all(null), broken);
  }
});

test("reset restores one screen row's default and leaves every other row as the person set it", () => {
  const moved = edited(edited(edited(setup(), "sessions", "ctrl+n"), "inbox", "ctrl+t"), "jump", "ctrl+y");
  const reset = edited(moved, "sessions", HEADLESS_ROWS[0]!.defaultChord);
  assert.deepEqual(headlessRowValues(reset), { ...headlessRowValues(moved), sessions: { chord: "ctrl+s", others: [] } });
  assert.equal(chat(reset)["ctrl+t"], "command:mission-key-waiting");
  assert.equal(chat(reset)["ctrl+y 1"], "command:mission-session-1");
});

const file = (bindings: Record<string, string | null>) => ({ bindings: [{ context: "Chat", bindings }] });

test("Jump to refuses a move that would put two commands on one chord", () => {
  for (const other of ["ctrl+n 1", "ctrl+n 1 q"]) {
    const result = setHeadlessRow(file({ "ctrl+x 1": "command:mission-session-1", [other]: "command:mission-session-2" }), "jump", "ctrl+t");
    assert.ok(!result.ok && /would clash/.test(result.error), other);
  }
});

test("Jump to reports and moves every chord a jump has, and leaves a single key added beside one", () => {
  const both = file({ "ctrl+x 1": "command:mission-session-1", "ctrl+n 1": "command:mission-session-1", "ctrl+alt+1": "command:mission-session-1" });
  assert.deepEqual(headlessRowValues(both).jump, { chord: null, others: ["ctrl+x", "ctrl+n"] });
  const moved = chat(edited(both, "jump", "ctrl+t"));
  assert.deepEqual(Object.keys(moved).filter((chord) => moved[chord] === "command:mission-session-1"), ["ctrl+t 1", "ctrl+alt+1"]);
});

test("a jump unbound with null stays unbound across repeated prefix changes", () => {
  for (const start of ["ctrl+x", "ctrl+n"]) {
    const stale = setup();
    const first = start === "ctrl+x" ? stale : (edited(stale, "jump", start) as typeof stale);
    for (const [chord, action] of Object.entries(chat(first))) {
      if (action === "command:mission-session-1") chat(first)[chord] = null;
    }
    const twice = edited(edited(first, "jump", "ctrl+t"), "jump", "ctrl+y")!;
    assert.ok(!Object.values(chat(twice)).includes("command:mission-session-1"), start);
  }
});

test("a malformed binding block is a broken file, not one to write into", () => {
  for (const block of [{ context: "Chat", bindings: null }, { bindings: {} }, "text", { context: "Chat", bindings: { "ctrl+n": 3 } }]) {
    assert.ok(keybindingsShapeError({ bindings: [block] }), JSON.stringify(block));
    assert.equal(setHeadlessRow({ bindings: [block] }, "retro", "ctrl+g").ok, false);
  }
});
